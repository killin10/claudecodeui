"""Exercise the product API with a disposable database, cloud credentials and native session history."""
import json
import os
import runpy
import shutil
import secrets
import signal
import socket
import subprocess
import sqlite3
import tempfile
import time
from pathlib import Path

spike = runpy.run_path(str(Path(__file__).with_name("personal-agent.py")))
request = spike["request"]


def wait_for(root, check, seconds=170):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        with sqlite3.connect(root / "auth.db") as db:
            failed = db.execute("select task, revision, state,error from agent_runs where state in ('failed','interrupted')").fetchone()
            if failed:
                raise AssertionError(failed)
        time.sleep(1)
    raise TimeoutError(check.__name__)


def exercise(root, env, base):
    api = base + "/api/personal-agent"
    with spike["server"](env, base):
        auth = request(base + "/api/auth/register", dict(username="acceptance", password=secrets.token_urlsafe()))
        header = {"Authorization": "Bearer " + auth["token"]}
        request(base + "/api/user/complete-onboarding", {}, header)
        request(base + "/api/user/preferences", {"userLanguage": "zh-CN"}, header, method="PATCH")
        def post(route, **body):
            return request(api + route, dict(requestId=secrets.token_hex(12), **body), header)
        def get(route):
            return request(api + route, headers=header)
        model = spike["MODELS"][0]
        resource = post("/resources", name="设备资料.txt",body="设备 KITE-47，颜色琥珀色。")
        instruction = "请为我创建一项任务，用已授权的「设备资料.txt」写一句保留设备编号和颜色的中文标签。任务执行期间请使用 notify_user 工具发送关键进展「已核对设备资料」，然后继续工作。先交给我初稿，等我确认后才能定稿。"
        def browser(phase, **details):
            subprocess.run(["node", str(Path(__file__).with_name("personal-agent-browser.mjs"))],
                           input=json.dumps(dict(base=base,token=auth["token"],phase=phase,**details)),
                           text=True, check=True)
        # Supply a test Codex credential to exercise a change of executor as well as cloud model.
        cross_executor = bool(os.environ.get("CLOUDCLI_TEST_CODEX_AUTH_FILE"))
        initial = {"provider": "opencode", "model": model, "effort": ""}
        if cross_executor:
            catalog = get("/models?provider=codex")
            selected = next(item for item in catalog["OPTIONS"] if item["value"] == catalog["DEFAULT"])
            levels = [level["value"] for level in selected.get("effort", {}).get("values", [])]
            initial = dict(provider="codex", model=selected["value"], effort="low" if "low" in levels else "")
        initial["permissionMode"] = "acceptEdits"
        if cross_executor and os.environ.get("PLAYWRIGHT_MODULE"):
            browser("configure", execution=initial)
        else:
            post("/settings", **initial)
        if os.environ.get("PLAYWRIGHT_MODULE"):
            browser("create", instruction=instruction)
        else:
            post("/messages", body=instruction,resourceIds=[resource["id"]])
        task_id = wait_for(root, lambda: next((t["id"] for t in get("/tasks")), None))
        route = "/tasks/" + task_id
        wait_for(root, lambda: get(route)["task"]["status"] == "waiting")
        wait_for(root, lambda: any(m["role"] == "assistant" and m["body"] for m in get("/messages")))
        # Task reports are visible before the executor finishes its own turn.
        wait_for(root, lambda: get(route)["runs"][0]["state"] == "succeeded")
        draft = get(route)
        assert all(draft["task"][key] == value for key, value in initial.items())
        events = get("/events")
        assert {"progress", "question"} <= {e["kind"] for e in events if e["task"] == task_id}, events
        assert draft["artifacts"] and "KITE-47" in draft["artifacts"][0]["body"]
        print("draft",task_id,draft["runs"][0]["session"],flush=True)
    with spike["server"](env, base) as process:
        if os.environ.get("PLAYWRIGHT_MODULE"):
            browser("revise", taskId=task_id)
        else:
            post(route + "/replies", revision=draft["task"]["revision"], questionId=draft["task"]["questionId"],
                 body="先修改初稿，加上库位 RIVER-19。改完继续等我确认。")
        wait_for(root, lambda: get(route)["task"]["status"] == "waiting" and sum(r["state"] == "succeeded" for r in get(route)["runs"]) >= 2)
        final = get(route)
        assert "RIVER-19" in final["artifacts"][0]["body"]
        assert len({r["session"] for r in final["runs"]}) == 1
        assert len({r["submission"] for r in final["runs"]}) == 2, [(r["revision"],r["state"],r["submission"]) for r in final["runs"]]
        print("PASS resumed after restart with a new submission and artifact",flush=True)
        handoff_selection = dict(provider="opencode", model=spike["MODELS"][1], effort="", permissionMode="bypassPermissions")
        if cross_executor and os.environ.get("PLAYWRIGHT_MODULE"):
            browser("configure", taskId=task_id, execution=handoff_selection)
        else:
            post(route + "/commands", action="execution", revision=final["task"]["revision"], **handoff_selection)
        post("/messages", body="请用 list_tasks 找到 KITE-47 任务，get_task 和 read_artifact 读取最新版。现在我确认定稿，请通过 reply_to_task 把这个决定传给任务，要求加上批次 CLOUD-92。")
        def handed_off():
            current = get(route)
            if current["task"]["status"] not in ("waiting", "completed"):
                return None
            if current["runs"][0]["model"] == spike["MODELS"][1] and current["runs"][0]["state"] == "succeeded":
                return current
        handoff = wait_for(root, handed_off, 240)
        # Adding a batch changes the draft. The executor may ask for confirmation of this new version.
        if handoff["task"]["status"] == "waiting":
            assert all(s in handoff["artifacts"][0]["body"] for s in ["CLOUD-92","KITE-47","RIVER-19"])
            post(route + "/replies", revision=handoff["task"]["revision"], questionId=handoff["task"]["questionId"],
                 body="我确认已展示的含批次 CLOUD-92 的版本就是最终稿，批准定稿。",
                 approve=bool(handoff["task"]["approval"]))
        wait_for(root, lambda: get(route)["task"]["status"] == "completed",240)
        finished = get(route)
        assert finished["runs"][0]["permissionMode"] == handoff_selection["permissionMode"]
        assert finished["runs"][-1]["permissionMode"] == initial["permissionMode"]
        assert finished["runs"][0]["model"] == spike["MODELS"][1]
        assert len({r["session"] for r in finished["runs"]}) == 2
        assert all(s in finished["artifacts"][0]["body"] for s in ["CLOUD-92","KITE-47","RIVER-19"]), (finished["task"]["summary"], finished["artifacts"][0]["body"])
        print("PASS cross-provider final artifact and main-session MCP reply",flush=True)
        with sqlite3.connect(root / "auth.db") as db:
            snapshots = db.execute("select input from agent_runs where task=?", (task_id,)).fetchall()
            assert all(resource["id"] in [r["id"] for r in json.loads(s[0])["resources"]] for s in snapshots)
        # Wait for the previous main turn's final answer so the crash targets a distinct submission.
        def main_idle():
            with sqlite3.connect(root / "auth.db") as db:
                return not db.execute("select 1 from agent_runs where task='' and state in ('active','queued')").fetchone()
        wait_for(root,main_idle)
        question = "直接回答 17 加 25 的结果。"
        if os.environ.get("PLAYWRIGHT_MODULE"):
            browser("conversation", instruction=question)
            with sqlite3.connect(root / "auth.db") as db:
                direct_run, = db.execute("select id from agent_runs where task='' order by rowid desc limit 1").fetchone()
        else:
            direct_run = post("/messages", body=question)["run"]
        wait_for(root,main_idle)
        assert "42" in get("/messages")[-1]["body"]
        interrupted = post("/messages",body="请直接解释什么是质数，用三个例子说明。")
        def in_flight():
            with sqlite3.connect(root / "auth.db") as db:
                return db.execute("select s.id from session_submissions s join agent_runs r on r.submission=s.id where r.id=? and s.state='running'",(interrupted["run"],)).fetchone()
        spike["until"](in_flight)
        # This process group contains only the disposable API server and its owned cloud executor.
        os.killpg(process.pid,signal.SIGKILL)
        process.wait()
    with spike["server"](env,base):
        spike["until"](main_idle)
        with sqlite3.connect(root / "auth.db") as db:
            state = db.execute("select state from agent_runs where id=?",(interrupted["run"],)).fetchone()
            assert state == ("interrupted",), state
            assert db.execute("select count(*) from agent_runs where task='' and rowid>(select rowid from agent_runs where id=?)",(direct_run,)).fetchone() == (1,)
        print("PASS direct answer and interrupted execution recovered without replay",flush=True)


def exercise_reminder(root, env, base):
    api = base+'/api/personal-agent'
    with spike["server"](env,base):
        auth=request(base+'/api/auth/register',dict(username='minute',password=secrets.token_urlsafe()))
        header={'Authorization':'Bearer '+auth['token']}
        post=lambda route,**args:request(api+route,dict(requestId=secrets.token_hex(12),**args),header)
        get=lambda route:request(api+route,headers=header)
        request(base+'/api/user/complete-onboarding',{},header)
        post('/settings',provider='opencode',model='openai/gpt-6.2-astra',effort='',permissionMode='bypassPermissions')
        post('/messages',body='1 分钟后提醒我，在新任务中执行。请让任务安排到期后再唤起自己的会话，由届时的模型告诉我「一分钟到了」。')
        task=wait_for(root,lambda:next(iter(get('/tasks')),None))
        route='/tasks/'+task['id']
        wait_for(root,lambda:get(route)['runs'][0]['state']=='succeeded')
        assert get(route)['task']['status']=='running',get(route)['task']
        with sqlite3.connect(root / 'auth.db') as db:
            native, = db.execute('select provider_session_id from sessions where session_id=?',
                                 (get(route)['runs'][0]['session'],)).fetchone()
        store = Path(env['XDG_DATA_HOME']) / 'opencode' / 'opencode.db'
        with sqlite3.connect(store) as db:
            alarm, due = db.execute("select id,next_due_at from automation where session_id=? and json_extract(action,'$.type')='prompt' and status='active'",(native,)).fetchone()
        wait_for(root, lambda: any(m["role"]=="assistant" and m["body"] for m in get('/messages')))
        print('PASS setup turn finished with task still running',flush=True)
    with spike["server"](env,base):
        deliveries=lambda:[e for e in get('/events') if e['task']==task['id'] and e['kind']=='delivery']
        result=wait_for(root,deliveries,210)
        assert len(result)==1 and '一分钟到了' in result[0]['body'],result
        assert get(route)['task']['status']=='completed'
        assert result[0]['time'] >= due, (result[0]['time'], due)
        with sqlite3.connect(store) as db:
            assert db.execute('select run_count,last_outcome from automation where id=?',(alarm,)).fetchone() == (1,'fired')
        if os.environ.get("PLAYWRIGHT_MODULE"):
            subprocess.run(["node", str(Path(__file__).with_name("personal-agent-browser.mjs"))],
                           input=json.dumps(dict(base=base, token=auth["token"], phase="reminder",
                                                 eventId=result[0]['id'], instruction=result[0]['body'])),
                           text=True, check=True)
        print('PASS autonomous reminder after service restart delivered to main conversation:',result[0]['body'],flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="cloudcli-assistant-acceptance-") as directory:
        root = Path(directory)
        (root / "auth.db").touch()
        env = {**os.environ, "HOME":directory, "HOST":"127.0.0.1", "DATABASE_PATH":str(root / "auth.db")}
        for key in ["DATA","CONFIG","STATE","CACHE"]:
            env["XDG_" + key + "_HOME"] = str(root / key.lower())
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            port = sock.getsockname()[1]
        env["SERVER_PORT"] = str(port)
        env = spike["provision_model"](env,root,spike["MODELS"][0])
        with subprocess.Popen(["opencode","auth","export","openai"], stdout=subprocess.PIPE) as source:
            subprocess.run(["opencode","--standalone","auth","import"],stdin=source.stdout,
                           stdout=subprocess.DEVNULL,env=env,check=True,cwd=root)
            if source.wait():
                raise RuntimeError("OpenAI cloud integration unavailable")
        if credential := os.environ.get("CLOUDCLI_TEST_CODEX_AUTH_FILE"):
            codex_home = root / ".codex"
            codex_home.mkdir(mode=0o700)
            shutil.copyfile(credential, codex_home / "auth.json")
            env["CODEX_HOME"] = str(codex_home)
        scenario = exercise_reminder if os.environ.get("CLOUDCLI_TEST_MINUTE_REMINDER") else exercise
        scenario(root,env,f"http://127.0.0.1:{port}")
