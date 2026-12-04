"""Run the two-model handoff on a disposable local CloudCLI server (OpenCode V2)."""

import json
import os
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
MODELS = ("zhipuai-coding-plan/glm-5.3-flash", "openai/gpt-6.2-sol")
REQUEST = "Draft a short English equipment label. Include asset KITE-47 and color amber."
REVISION = "Keep the asset and color. Add storage bin RIVER-19."


def request(url, body=None, headers=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    query = urllib.request.Request(url, data, {"Content-Type": "application/json", **(headers or {})}, method=method)
    with urllib.request.urlopen(query, timeout=90) as response:
        return json.load(response)


@contextmanager
def server(env, base):
    process = subprocess.Popen(
        ["node", "dist-server/server/index.js"], env=env, cwd=REPO,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
    )
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(f"Test server exited: {process.returncode}")
            try:
                request(base + "/api/auth/status")
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise TimeoutError("Test server readiness")
        yield process
    finally:
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def cloud_turn(base, key, workspace, model, prompt, phase):
    api = base + "/api/session-control/v1/sessions"
    auth = {"x-api-key": key}
    session = request(api, dict(provider="opencode", model=model, projectPath=str(workspace),
                                clientToken=phase, permissionMode="plan"), auth)["sessionId"]
    submit = api + "/" + session + "/messages"
    body = dict(message=prompt + " Reply with just the label. Use no tools.", clientToken=phase)
    first = request(submit, body, auth)["submissionId"]
    # Simulate a lost acknowledgement by issuing the original request again.
    assert request(submit, body, auth)["submissionId"] == first
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        row = request(api + "/" + session + "/submissions/" + first, headers=auth)
        if row["state"] == "succeeded":
            # OpenCode streams cumulative snapshots. This fixture requests one text label.
            answer = next(item["content"] for item in reversed(row["result"]) if item["kind"] == "text")
            print(phase, model, session, first, answer, flush=True)
            return answer
        if row["state"] not in ("queued", "running"):
            raise RuntimeError(f"{model}: {row['state']} {row.get('error')}")
        time.sleep(0.5)
    raise TimeoutError(model)


def recovery_test(root):
    # Separate receiver and agent databases simulate a crash between their commits.
    ledger = root / "actions.db"
    with sqlite3.connect(ledger) as db:
        db.execute("create table action(id text primary key, state text)")
        db.executemany("insert into action values (?, 'pending')", [("sent",), ("unknown",)])
    with sqlite3.connect(root / "receiver.db") as receiver:
        receiver.execute("create table receipt(id text primary key)")
        receiver.execute("insert into receipt values ('sent')")
    with sqlite3.connect(ledger) as db, sqlite3.connect(root / "receiver.db") as receiver:
        for (action,) in db.execute("select id from action where state='pending'").fetchall():
            receipt = receiver.execute("select id from receipt where id=?", (action,)).fetchone()
            db.execute("update action set state=? where id=?", ("confirmed" if receipt else "verify", action))
        assert dict(db.execute("select * from action")) == {"sent": "confirmed", "unknown": "verify"}
        assert receiver.execute("select count(*) from receipt").fetchone()[0] == 1
    print("receipt recovered; unknown action held for verification", flush=True)


def until(check, seconds=30):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.15)
    raise TimeoutError(check.__name__)


def stop_tests(base, key, token, workspace):
    api = base + "/api/session-control/v1/sessions"
    auth = {"x-api-key": key}
    session = request(api, dict(provider="opencode", model=MODELS[1], projectPath=str(workspace),
                                permissionMode="default"), auth)["sessionId"]
    url = api + "/" + session

    def send(prompt):
        receipt = request(url + "/messages", {"message": prompt}, auth)
        return url + "/submissions/" + receipt["submissionId"]

    active = send("List 200 synthetic equipment labels, one per line. No tools.")
    until(lambda: request(active, headers=auth)["state"] == "running")
    queued = send("Reply ONLY with QUEUED_TEST.")
    assert request(queued, headers=auth)["state"] == "queued"
    for address in (queued, active):
        request(address + "/cancel", {}, auth)
        until(lambda: request(address, headers=auth)["state"] == "cancelled")
    until(lambda: request(url, headers=auth)["executionState"] == "idle")
    print("PASS: queued and active cancelled, session idle", flush=True)

    command = "echo $$ > probe.pid; exec sleep 90"
    background = send(f"Use the shell tool with background=true to run exactly: {command}. "
                      "This is a disposable stop test. Respond immediately after it starts; do not wait.")
    def held_task():
        row = request(background, headers=auth)
        if row["state"] in ("failed", "waiting-for-input", "cancelled"):
            raise RuntimeError("Background fixture: " + row["state"])
        if row["state"] == "succeeded":
            sessions = request(base + "/api/providers/sessions/running",
                               headers={"Authorization": "Bearer " + token})["data"]["sessions"]
            return next((s["tasks"][0] for s in sessions if s["sessionId"] == session and s.get("tasks")), None)
    task = until(held_task, 45)
    pid = int((workspace / "probe.pid").read_text())
    os.kill(pid, 0)
    ws_program = """
const [url, token, sessionId, taskId] = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const ws = new WebSocket(url + '/ws?token=' + encodeURIComponent(token));
ws.onopen = () => ws.send(JSON.stringify({type:'chat.stop-task', sessionId, taskId}));
setTimeout(() => ws.close(), 800);
"""
    subprocess.run(["node", "-e", ws_program], input=json.dumps([
        base.replace("http:", "ws:"), token, session, task["taskId"]]), text=True, timeout=5, check=True)
    def process_exited():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
    until(process_exited, 8)
    print("PASS: completed foreground, tracked background task stopped, shell PID exited", flush=True)


def run_worker(root, base, key):
    with sqlite3.connect(root / "agent.db") as db:
        original, batch, draft, revision, state = db.execute(
            "select request, batch, draft, revision, state from task"
        ).fetchone()
        if state == "drafting":
            prompt = f"{original} Include batch {batch}. Use only the supplied facts."
            draft = cloud_turn(base, key, root / "workspace", MODELS[0], prompt, "draft")
            assert batch in draft and "KITE-47" in draft and "amber" in draft.lower()
            db.execute("update task set draft=?, state='waiting'", (draft,))
        elif state == "waiting" and revision:
            prompt = f"{original}\nDraft: {draft}\n{revision}"
            final = cloud_turn(base, key, root / "workspace", MODELS[1], prompt, "final")
            assert all(word.lower() in final.lower() for word in (batch, "KITE-47", "amber", "RIVER-19"))
            db.execute("update task set final=?, state='complete'", (final,))


def start_worker(root, base, key):
    subprocess.run([sys.executable, __file__, "--worker", str(root), base],
                   input=key, text=True, check=True)


def provision_model(env, root, model):
    integration = model.split("/")[0]
    isolated = {**env, "XDG_DATA_HOME": str(root / integration)}
    # Only this integration is present in the new runtime's credential and history store.
    with subprocess.Popen(["opencode", "auth", "export", integration], stdout=subprocess.PIPE) as source:
        subprocess.run(["opencode", "--standalone", "auth", "import"], stdin=source.stdout,
                       stdout=subprocess.DEVNULL, env=isolated, check=True, cwd=root)
        if source.wait():
            raise RuntimeError("Credential unavailable: " + integration)
    return isolated


def run(root):
    recovery_test(root)
    workspace = root / "workspace"
    workspace.mkdir()
    env = {**os.environ, "HOME": str(root), "HOST": "127.0.0.1",
           "DATABASE_PATH": str(root / "auth.db")}
    for name in ("DATA", "CONFIG", "CACHE", "STATE"):
        env["XDG_" + name + "_HOME"] = str(root / name.lower())
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env["SERVER_PORT"] = str(port)
    base = f"http://127.0.0.1:{port}"
    with sqlite3.connect(root / "agent.db") as db:
        db.execute("create table task(request text, batch text, draft text, revision text, final text, state text)")
        db.execute("insert into task(request,batch,state) values (?, ?, 'drafting')",
                   (REQUEST, secrets.token_hex(4).upper()))
    with server(provision_model(env, root, MODELS[0]), base):
        user = request(base + "/api/auth/register", dict(username="spike", password=secrets.token_urlsafe()))
        key = request(base + "/api/settings/api-keys", {"keyName": "probe"},
                      {"Authorization": "Bearer " + user["token"]})["apiKey"]["apiKey"]
        start_worker(root, base, key)
    with server(provision_model(env, root, MODELS[1]), base), sqlite3.connect(root / "agent.db") as db:
        start_worker(root, base, key)
        assert db.execute("select state from task").fetchone() == ("waiting",)
        db.execute("update task set revision=?", (REVISION,))
        db.commit()
        start_worker(root, base, key)
        assert db.execute("select state from task").fetchone() == ("complete",)
        print("PASS: server restarted, new provider session completed the saved task", flush=True)
        stop_tests(base, key, user["token"], workspace)


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:2] == ["--worker"]:
        run_worker(Path(sys.argv[2]), sys.argv[3], sys.stdin.read())
        sys.exit(0)
    with tempfile.TemporaryDirectory(prefix="cloudcli-agent-probe-") as directory:
        if sys.argv[1:] == ["--receipts-only"]:
            recovery_test(Path(directory))
        else:
            run(Path(directory))
