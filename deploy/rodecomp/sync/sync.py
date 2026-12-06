"""Bidirectional fast-forward-only sync between GitHub and Forgejo, driven by webhooks.

SYNC_REPOS lists the mirrored repositories, one per line: `<name> <github url> <forgejo url>`.
Each repo uses the deploy key /secrets/<name>_sync (GitHub deploy keys are single-repo).

Any signed push event for a repo triggers a full reconcile of its branches and tags:
- a branch deleted on one side is deleted on the other, when the other side still holds the commit both sides had
  at the last sync (refs/sync/base/heads/*); if it moved since, the change wins and the branch is re-created;
- a ref missing on one side and never synced is created there;
- a branch behind on one side is fast-forwarded;
- a diverged branch or a tag pointing at different commits is logged and left alone.
Nothing is ever force-pushed. Tags are never deleted, and no deletion runs when one side lists no branch at all
(an empty or unreadable remote must not wipe the other).
"""
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

SECRETS = "/secrets"
REMOTES = ("github", "forgejo")


def secret(name):
    with open(os.path.join(SECRETS, name), encoding="utf-8") as f:
        return f.read().strip()


WEBHOOK_SECRET = secret("webhook_secret.txt").encode()
FORGEJO_TOKEN = secret("forgejo_token.txt")


def log(msg):
    print(msg, flush=True)


class Repo:
    def __init__(self, name, github_url, forgejo_url):
        self.name = name
        self.github_url = github_url
        self.forgejo_url = forgejo_url
        self.work = f"/work/{name}.git"
        self.key = f"/root/.ssh/{name}_sync"
        # Events arriving during a run coalesce into one follow-up run.
        self.pending = threading.Event()

    def log(self, msg):
        log(f"[{self.name}] {msg}")

    def git(self, *args, check=True):
        r = subprocess.run(["git", "-C", self.work, *args], capture_output=True, text=True)
        if check and r.returncode:
            raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()}")
        return r

    def setup(self):
        # Bind-mounted Windows files are world-readable; ssh refuses such keys.
        shutil.copyfile(os.path.join(SECRETS, f"{self.name}_sync"), self.key)
        os.chmod(self.key, 0o600)

        # Token as a header (scoped to the Forgejo host) survives Forgejo's redirects, unlike URL userinfo.
        forgejo_host = "/".join(self.forgejo_url.split("/", 3)[:3])

        if not os.path.isdir(self.work):
            subprocess.run(["git", "init", "--bare", "-q", self.work], check=True)
        for name, url in (("github", self.github_url), ("forgejo", self.forgejo_url)):
            if self.git("remote", "get-url", name, check=False).returncode:
                self.git("remote", "add", name, url)
            else:
                self.git("remote", "set-url", name, url)
            # Each remote's branches and tags live in their own namespace so they can be compared.
            self.git("config", "--replace-all", f"remote.{name}.fetch", f"+refs/heads/*:refs/sync/{name}/heads/*")
            self.git("config", "--add", f"remote.{name}.fetch", f"+refs/tags/*:refs/sync/{name}/tags/*")
            self.git("config", f"remote.{name}.tagOpt", "--no-tags")
        self.git("config", f"http.{forgejo_host}/.extraHeader", f"Authorization: token {FORGEJO_TOKEN}")
        self.git("config", "core.sshCommand", f"ssh -i {self.key} -o IdentitiesOnly=yes")

    def refs(self, remote, kind):
        prefix = f"refs/sync/{remote}/{kind}/"
        out = self.git("for-each-ref", "--format=%(refname) %(objectname)", prefix).stdout
        return {line.split()[0][len(prefix):]: line.split()[1] for line in out.splitlines()}

    def is_ancestor(self, a, b):
        return self.git("merge-base", "--is-ancestor", a, b, check=False).returncode == 0

    def push(self, remote, sha, ref):
        self.git("push", "--porcelain", remote, f"{sha}:{ref}")
        self.log(f"pushed {ref} {sha[:10]} -> {remote}")

    def delete(self, remote, ref):
        self.git("push", "--porcelain", remote, f":{ref}")
        self.log(f"deleted {ref} -> {remote}")

    def reconcile(self):
        for remote in REMOTES:
            self.git("fetch", "--prune", "-q", remote)

        # What both sides held after the last reconcile: tells a deletion on one side from a branch new on the other.
        gh, fj, base = self.refs("github", "heads"), self.refs("forgejo", "heads"), self.refs("base", "heads")
        deletions = bool(gh) and bool(fj)
        if not deletions and base:
            self.log("a side lists no branch: deletions not propagated this run")
        synced = {}
        for branch in sorted(gh.keys() | fj.keys()):
            a, b, ref = gh.get(branch), fj.get(branch), f"refs/heads/{branch}"
            if a == b:
                synced[branch] = a
                continue
            if None in (a, b):
                present, sha = ("github", a) if b is None else ("forgejo", b)
                missing = "forgejo" if b is None else "github"
                if deletions and base.get(branch) == sha:
                    # Gone from one side and untouched on the other since the last sync: deleted on purpose.
                    self.delete(present, ref)
                else:
                    self.push(missing, sha, ref)
                    synced[branch] = sha
            elif self.is_ancestor(b, a):
                self.push("forgejo", a, ref)
                synced[branch] = a
            elif self.is_ancestor(a, b):
                self.push("github", b, ref)
                synced[branch] = b
            else:
                self.log(f"DIVERGED {branch}: github={a[:10]} forgejo={b[:10]}, skipped")
                if branch in base:
                    synced[branch] = base[branch]
        for branch, sha in synced.items():
            if base.get(branch) != sha:
                self.git("update-ref", f"refs/sync/base/heads/{branch}", sha)
        for branch in base.keys() - synced.keys():
            self.git("update-ref", "-d", f"refs/sync/base/heads/{branch}")

        gh, fj = self.refs("github", "tags"), self.refs("forgejo", "tags")
        for tag in sorted(gh.keys() | fj.keys()):
            a, b, ref = gh.get(tag), fj.get(tag), f"refs/tags/{tag}"
            if a == b:
                continue
            if b is None:
                self.push("forgejo", a, ref)
            elif a is None:
                self.push("github", b, ref)
            else:
                self.log(f"TAG CONFLICT {tag}: github={a[:10]} forgejo={b[:10]}, skipped")

    def worker(self):
        while True:
            self.pending.wait()
            self.pending.clear()
            try:
                self.reconcile()
            except Exception as e:  # keep serving; next event retries
                self.log(f"sync failed: {e}")


def parse_repos(spec):
    repos = {}
    for line in spec.splitlines():
        if line.strip():
            name, github_url, forgejo_url = line.split()
            repos[name] = Repo(name, github_url, forgejo_url)
    return repos


REPOS = parse_repos(os.environ["SYNC_REPOS"])


def valid_signature(headers, body):
    expected = hmac.new(WEBHOOK_SECRET, body, hashlib.sha256).hexdigest()
    github = headers.get("X-Hub-Signature-256", "").removeprefix("sha256=")
    forgejo = headers.get("X-Forgejo-Signature") or headers.get("X-Gitea-Signature") or ""
    return any(sig and hmac.compare_digest(sig, expected) for sig in (github, forgejo))


def payload_repo(body):
    # GitHub and Forgejo both send repository.name; it matches the SYNC_REPOS name on both sides.
    try:
        return json.loads(body)["repository"]["name"]
    except (ValueError, KeyError, TypeError):
        return None


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not valid_signature(self.headers, body):
            self.send_response(401)
            self.end_headers()
            return
        event = self.headers.get("X-Forgejo-Event") or self.headers.get("X-GitHub-Event") or "?"
        # Forgejo also sends X-GitHub-Event for compatibility, so test its own header first.
        source = "forgejo" if "X-Forgejo-Event" in self.headers else "github"
        name = payload_repo(body)
        repo = REPOS.get(name)
        log(f"event {event} from {source} for {name}")
        if repo and event in ("push", "create"):
            repo.pending.set()
        self.send_response(202 if repo else 404)
        self.end_headers()

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    os.makedirs("/root/.ssh", exist_ok=True)
    for repo in REPOS.values():
        repo.setup()
        threading.Thread(target=repo.worker, daemon=True).start()
        repo.pending.set()  # reconcile once at startup to catch pushes missed while down
    log(f"listening on :9000 for {', '.join(REPOS)}")
    ThreadingHTTPServer(("0.0.0.0", 9000), Handler).serve_forever()
