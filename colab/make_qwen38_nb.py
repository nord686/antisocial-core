import json

cells = []


def md(s):
    cells.append({'cell_type': 'markdown', 'metadata': {}, 'source': s.splitlines(True)})


def code(s):
    cells.append({'cell_type': 'code', 'metadata': {}, 'source': s.splitlines(True), 'execution_count': None, 'outputs': []})


md('''# Local big models on Colab: Qwen3.8-27B + Qwen3.5-9B

Run all cells (Runtime -> Run all). On a GPU runtime both models start. On a CPU runtime only the 27B starts.

**Before the first run:** open the Colab **key icon** in the sidebar, add a Secret named `CORE_KEY` with the value of `antisocial-core-token` (the core admin token), and enable notebook access for it. The notebook uses it only to register its two tunnel URLs with antisocial-core. The key is read from Colab Secrets and is never printed or written into this notebook.

The last cell is a watchdog: it restarts llama-server, the local proxies and the Cloudflare tunnels if they die, and re-registers new tunnel URLs with the core automatically. Free Colab still stops a runtime after its idle/time limits and cannot restart itself after a runtime is dead; keep the tab open and rerun on a fresh runtime if Colab stops it. The 27B on a CPU runtime is very slow (~0.16 tok/s) and is used only as an unlimited last-resort fallback.''')

code(r'''%%bash
set -e
cd /content
echo "=== Qwen big-models bootstrap $(date -u) ==="
echo "cores: $(nproc)"; free -m | head -2; df -h /content | tail -1
GPU=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qi gpu; then GPU=1; fi
echo "GPU=$GPU"
if [ "$GPU" = "1" ]; then nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null || true; fi
mkdir -p /content/qwen38 && cd /content/qwen38
if [ "$GPU" = "1" ]; then
  mkdir -p gpu && cd gpu
  if ! find . -name llama-server -type f | grep -q .; then
    echo "[1g] downloading llama.cpp CUDA 12.8"
    curl -sSL --retry 3 -o llama-cuda.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13654/llama-b13654-bin-ubuntu-cuda-12.8-x64.tar.gz
    tar -xzf llama-cuda.tar.gz
    echo "[2g] downloading cudart 12.8"
    curl -sSL --retry 3 -o cudart.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13654/cudart-llama-b13654-bin-ubuntu-cuda-12.8-x64.tar.gz
    tar -xzf cudart.tar.gz
  fi
  cd /content/qwen38
else
  if ! find . -maxdepth 3 -name llama-server -type f | grep -q .; then
    echo "[1] downloading llama.cpp b13654 CPU"
    curl -sSL --retry 3 -o llama.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13654/llama-b13654-bin-ubuntu-x64.tar.gz
    tar -xzf llama.tar.gz
    SERVER=$(find . -maxdepth 3 -name llama-server -type f | head -1)
    chmod +x "$SERVER"
    echo "cpu server=$SERVER"
  fi
fi
if [ ! -f model/Qwen3.8-27B-UD-IQ2_XS.gguf ]; then
  echo "[3] downloading Qwen3.8-27B-UD-IQ2_XS.gguf"
  python3 - <<'EOFHF'
from huggingface_hub import hf_hub_download
p = hf_hub_download(repo_id='unsloth/Qwen3.8-27B-GGUF', filename='Qwen3.8-27B-UD-IQ2_XS.gguf', local_dir='/content/qwen38/model')
print('downloaded', p)
EOFHF
fi
if [ "$GPU" = "1" ] && [ ! -f model/Qwen3.5-9B-Q4_K_M.gguf ]; then
  echo "[3b] downloading Qwen3.5-9B-Q4_K_M.gguf"
  python3 - <<'EOFHF'
from huggingface_hub import hf_hub_download
p = hf_hub_download(repo_id='unsloth/Qwen3.5-9B-GGUF', filename='Qwen3.5-9B-Q4_K_M.gguf', local_dir='/content/qwen38/model')
print('downloaded', p)
EOFHF
fi
if [ ! -x cloudflared ]; then
  echo "[4] downloading cloudflared"
  curl -sSL --retry 3 -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
  chmod +x cloudflared
fi
echo "[5] files:"; ls -lh model cloudflared 2>/dev/null | head -10
''')

code(r'''%%bash
cd /content/qwen38
cat > start27.sh <<'EOS'
#!/bin/bash
cd /content/qwen38
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qi gpu; then SERVER=$(find gpu -name llama-server -type f | head -1); EXTRA="-ngl 99"; else SERVER=$(find . -maxdepth 3 -name llama-server -type f | head -1); EXTRA=""; fi
LIBPATHS=$(dirname "$SERVER")
for d in $(find /content/qwen38 -name '*.so*' -printf '%h\n' 2>/dev/null | sort -u); do LIBPATHS="$LIBPATHS:$d"; done
pkill -f 'llama-server.*--port 8081' 2>/dev/null || true
sleep 1
nohup env LD_LIBRARY_PATH="$LIBPATHS:${LD_LIBRARY_PATH:-}" "$SERVER" -m model/Qwen3.8-27B-UD-IQ2_XS.gguf --host 127.0.0.1 --port 8081 -c 2048 -t "$(nproc)" --parallel 1 -b 64 -ub 32 -ctk q8_0 --no-warmup $EXTRA > llama.log 2>&1 &
echo $! > llama27.pid
EOS
chmod +x start27.sh
bash start27.sh
echo "llama27 pid $(cat llama27.pid)"
READY=0
for i in $(seq 1 300); do
  if curl -sf http://127.0.0.1:8081/health >/dev/null 2>&1; then READY=1; echo "llama27 ready after ${i}x2s"; break; fi
  if grep -qiE 'out of memory|killed|error loading|failed to load|no CUDA-capable device|CUDA error' llama.log; then echo "LLAMA27 ERROR:"; tail -25 llama.log; break; fi
  if [ $((i % 20)) -eq 0 ]; then echo "waiting27 $i ($(date -u +%H:%M:%S))"; tail -1 llama.log; fi
  sleep 2
done
if [ "$READY" != "1" ]; then echo "27B NOT READY:"; tail -50 llama.log; else echo "READY27"; fi
nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null || true
''')

code(r'''%%bash
cd /content/qwen38
cat > start9b.sh <<'EOS'
#!/bin/bash
cd /content/qwen38
SERVER=$(find gpu -name llama-server -type f | head -1)
LIBPATHS=$(dirname "$SERVER")
for d in $(find /content/qwen38 -name '*.so*' -printf '%h\n' 2>/dev/null | sort -u); do LIBPATHS="$LIBPATHS:$d"; done
pkill -f 'llama-server.*--port 8082' 2>/dev/null || true
sleep 1
nohup env LD_LIBRARY_PATH="$LIBPATHS:${LD_LIBRARY_PATH:-}" "$SERVER" -m model/Qwen3.5-9B-Q4_K_M.gguf --host 127.0.0.1 --port 8082 -c 2048 -t "$(nproc)" --parallel 1 -b 64 -ub 32 -ctk q8_0 --no-warmup -ngl 99 > llama9b.log 2>&1 &
echo $! > llama9.pid
EOS
chmod +x start9b.sh
GPU=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qi gpu; then GPU=1; fi
if [ "$GPU" != "1" ]; then echo "NO_GPU: 9B skipped (CPU runtime)"; exit 0; fi
if [ ! -f model/Qwen3.5-9B-Q4_K_M.gguf ]; then echo "SKIP 9B (model file missing)"; exit 0; fi
bash start9b.sh
echo "llama9 pid $(cat llama9.pid)"
READY=0
for i in $(seq 1 200); do
  if curl -sf http://127.0.0.1:8082/health >/dev/null 2>&1; then READY=1; echo "llama9 ready after ${i}x2s"; break; fi
  if grep -qiE 'out of memory|killed|error loading|failed to load|CUDA error' llama9b.log; then echo "LLAMA9 ERROR:"; tail -20 llama9b.log; break; fi
  if [ $((i % 15)) -eq 0 ]; then echo "waiting9 $i"; tail -1 llama9b.log; fi
  sleep 2
done
if [ "$READY" != "1" ]; then echo "9B NOT READY:"; tail -40 llama9b.log; else echo "READY9"; fi
nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null || true
''')

code(r'''import os, secrets, json
BASE = '/content/qwen38'
os.makedirs(BASE, exist_ok=True)
try:
    from google.colab import userdata
    key = ''
    try:
        key = userdata.get('CORE_KEY') or ''
    except Exception as e:
        print('CORE_KEY secret is not set yet:', type(e).__name__)
    if key:
        os.chmod(BASE, 0o700)
        with open(BASE + '/core_key.txt', 'w') as f:
            f.write(key.strip())
        os.chmod(BASE + '/core_key.txt', 0o600)
        print('core key loaded from Colab Secrets')
    else:
        print('Add CORE_KEY in the Colab Secrets sidebar (key icon), then re-run this cell.')
except Exception as e:
    print('not running on Colab or Secrets unavailable:', type(e).__name__)

token = secrets.token_hex(12)
token2 = secrets.token_hex(12)
p27 = 18000 + secrets.randbelow(3000)
p9 = p27 + 1
json.dump({'p27': p27, 'p9': p9}, open(BASE + '/ports.json', 'w'))
open(BASE + '/path_token.txt', 'w').write(token)
open(BASE + '/path_token2.txt', 'w').write(token2)

PROXY = r"""
import http.server, json, re, threading, urllib.request, urllib.error

BASE_PATH = open('{TOKEN_FILE}').read().strip()
PREFIX = '/r/' + BASE_PATH
UPSTREAM = {UPSTREAM}

def upstream_ok():
    try:
        urllib.request.urlopen('http://127.0.0.1:%d/health' % UPSTREAM, timeout=4).read()
        return True
    except Exception:
        return False

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def _send(self, code, data):
        if isinstance(data, (dict, list)): data = json.dumps(data).encode()
        elif isinstance(data, str): data = data.encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.path.startswith(PREFIX + '/health') or self.path == PREFIX + '/' or self.path == PREFIX + '/local/info':
            ok = upstream_ok()
            return self._send(200 if ok else 503, {{'ok': ok, 'ready': ok, 'model': '{MODEL}', 'label': '{LABEL}', 'phase': 'ready' if ok else 'starting', 'port': UPSTREAM, 'ctx': 2048, 'service': 'colab-local-node'}})
        return self._send(404, {{'ok': False, 'error': 'not_found'}})
    def do_POST(self):
        if not self.path.startswith(PREFIX + '/local/v1/chat/completions') and not self.path.startswith(PREFIX + '/v1/chat/completions'):
            return self._send(404, {{'ok': False, 'error': 'not_found'}})
        if not upstream_ok():
            return self._send(503, {{'ok': False, 'error': 'model_not_ready', 'model': '{MODEL}'}})
        try:
            n = int(self.headers.get('content-length') or 0)
            body = self.rfile.read(min(n, 4 * 1024 * 1024))
            holder = {{}}
            def work():
                try:
                    req = urllib.request.Request('http://127.0.0.1:%d/v1/chat/completions' % UPSTREAM, data=body, headers={{'content-type': 'application/json'}})
                    try:
                        r = urllib.request.urlopen(req, timeout=900)
                        holder['data'] = r.read(); holder['code'] = r.status
                    except urllib.error.HTTPError as e:
                        holder['data'] = e.read(); holder['code'] = e.code
                except Exception as e:
                    holder['data'] = json.dumps({{'ok': False, 'error': str(e)[:300]}}).encode(); holder['code'] = 500
            th = threading.Thread(target=work, daemon=True)
            th.start()
            # Send headers immediately and whitespace keepalive chunks so Cloudflare does not
            # cut a long generation (CPU 27B can take minutes).
            self.send_response(200)
            self.send_header('content-type', 'application/json')
            self.send_header('transfer-encoding', 'chunked')
            self.end_headers()
            while th.is_alive():
                self.wfile.write(b'400\r\n' + b' ' * 1024 + b'\r\n')
                self.wfile.flush()
                th.join(4)
            data = holder.get('data', b'{{"ok":false,"error":"empty"}}')
            self.wfile.write(('%x\r\n' % len(data)).encode() + data + b'\r\n')
            self.wfile.write(b'0\r\n\r\n')
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            try: self._send(500, {{'ok': False, 'error': str(e)[:300]}})
            except Exception: pass

http.server.ThreadingHTTPServer(('0.0.0.0', {LISTEN}), H).serve_forever()
"""
open(BASE + '/proxy.py', 'w').write(PROXY.format(TOKEN_FILE=BASE + '/path_token.txt', MODEL='qwen3.8-27b', LABEL='Qwen3.8-27B-UD-IQ2_XS', UPSTREAM=8081, LISTEN=p27))
open(BASE + '/proxy2.py', 'w').write(PROXY.format(TOKEN_FILE=BASE + '/path_token2.txt', MODEL='qwen3.5-9b', LABEL='Qwen3.5-9B-Q4_K_M', UPSTREAM=8082, LISTEN=p9))
print('PATH_TOKEN=' + token)
print('PATH_TOKEN2=' + token2)
print('ports', p27, p9)
''')

code(r'''%%bash
cd /content/qwen38
cat > sync_core.py <<'EOS'
import json, sys, urllib.request, urllib.error
BASE = 'https://antisocial-core.onrender.com'
def key():
    try:
        return open('/content/qwen38/core_key.txt').read().strip()
    except Exception:
        return ''
def get_health():
    return json.load(urllib.request.urlopen(BASE + '/health', timeout=30))
def sync(url27, url9):
    k = key()
    if not k:
        print('sync skipped: no CORE_KEY (add it in Colab Secrets and rerun setup cell)')
        return False
    if not url27:
        print('sync skipped: 27B tunnel URL is empty')
        return False
    h = get_health()
    nodes = (h.get('local') or {}).get('nodes') or []
    urls = [str(n.get('url') or '').strip() for n in nodes]
    if len(urls) < 11:
        print('sync skipped: core returns', len(urls), 'local nodes')
        return False
    before = list(urls)
    urls[9] = url27.rstrip('/')
    if url9:
        urls[10] = url9.rstrip('/')
    if urls == before:
        print('core already has these tunnel URLs')
        return False
    body = json.dumps({'what': 'local_nodes_set', 'urls': urls}).encode()
    req = urllib.request.Request(BASE + '/admin/test', data=body, headers={'content-type': 'application/json', 'authorization': 'Bearer ' + k, 'x-core-key': k})
    try:
        out = urllib.request.urlopen(req, timeout=90).read().decode()
        print('core update:', out[:300])
        return True
    except urllib.error.HTTPError as e:
        print('core update HTTP', e.code, e.read().decode()[:200])
    except Exception as e:
        print('core update error:', str(e)[:200])
    return False
if __name__ == '__main__':
    urls = json.load(open('/content/qwen38/tunnels.json'))
    sync(urls['27'], urls.get('9', ''))
EOS
python3 -m py_compile sync_core.py && echo SYNC_OK
''')

code(r'''%%bash
cd /content/qwen38
PORT27=$(python3 -c "import json;print(json.load(open('ports.json'))['p27'])")
PORT9=$(python3 -c "import json;print(json.load(open('ports.json'))['p9'])")
echo "ports $PORT27 $PORT9"
pkill -f 'proxy.py' 2>/dev/null || true
pkill -f 'proxy2.py' 2>/dev/null || true
pkill -f 'cloudflared tunnel --url http://127.0.0.1:' 2>/dev/null || true
sleep 1
nohup python3 proxy.py > proxy.log 2>&1 & echo $! > proxy.pid
nohup python3 proxy2.py > proxy2.log 2>&1 & echo $! > proxy2.pid
sleep 1
rm -f cf.log cf2.log
nohup ./cloudflared tunnel --url http://127.0.0.1:$PORT27 --no-autoupdate > cf.log 2>&1 & echo $! > cf27.pid
nohup ./cloudflared tunnel --url http://127.0.0.1:$PORT9 --no-autoupdate > cf2.log 2>&1 & echo $! > cf9.pid
CF=""; CF2=""
for i in $(seq 1 60); do
  [ -z "$CF" ] && CF=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' cf.log | head -1)
  [ -z "$CF2" ] && CF2=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' cf2.log | head -1)
  if [ -n "$CF" ] && [ -n "$CF2" ]; then break; fi
  sleep 2
done
TOKEN=$(cat path_token.txt)
TOKEN2=$(cat path_token2.txt)
echo "PATH_TOKEN=$TOKEN"
echo "PATH_TOKEN2=$TOKEN2"
echo "NODE_BASE_CF=$CF/r/$TOKEN"
echo "NODE_BASE_CF2=$CF2/r/$TOKEN2"
if [ -z "$CF" ]; then echo "CF FAILED:"; tail -15 cf.log 2>/dev/null; fi
if [ -z "$CF2" ]; then echo "CF2 FAILED:"; tail -15 cf2.log 2>/dev/null; fi
echo "health27:"; curl -s -m 20 "$CF/r/$TOKEN/health"; echo
echo "health9:"; curl -s -m 20 "$CF2/r/$TOKEN2/health"; echo
python3 - <<'EOP'
import json
cf = ''
for line in open('/content/qwen38/cf.log', errors='ignore'):
    pass
import re
t = open('/content/qwen38/cf.log', errors='ignore').read()
m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', t)
cf = m.group(0) if m else ''
t2 = open('/content/qwen38/cf2.log', errors='ignore').read()
m2 = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', t2)
cf2 = m2.group(0) if m2 else ''
t27 = open('/content/qwen38/path_token.txt').read().strip()
t9 = open('/content/qwen38/path_token2.txt').read().strip()
json.dump({'27': (cf + '/r/' + t27) if cf else '', '9': (cf2 + '/r/' + t9) if cf2 else ''}, open('/content/qwen38/tunnels.json', 'w'))
print('tunnels saved')
EOP
python3 sync_core.py
''')

code(r'''import json, os, re, signal, subprocess, time, urllib.request, urllib.error, urllib.parse

BASE = '/content/qwen38'
os.chdir(BASE)
TOKEN = open(BASE + '/path_token.txt').read().strip()
TOKEN2 = open(BASE + '/path_token2.txt').read().strip()
HAS_GPU = False
try:
    HAS_GPU = subprocess.run(['nvidia-smi', '-L'], capture_output=True, timeout=5).returncode == 0
except Exception:
    HAS_GPU = False
print('watchdog start: GPU=', HAS_GPU, flush=True)

def alive(pidfile):
    try:
        pid = int(open(pidfile).read().strip())
        os.kill(pid, 0)
        return True
    except Exception:
        return False

def lan_health(port):
    try:
        r = urllib.request.urlopen('http://127.0.0.1:%d/r/%s/health' % (port, TOKEN if port != 0 else ''), timeout=5)
        return r.status == 200
    except urllib.error.HTTPError as e:
        return e.code == 200
    except Exception:
        return False

def start_llama(kind):
    script = BASE + ('/start27.sh' if kind == '27' else '/start9b.sh')
    subprocess.Popen(['bash', script], stdout=open(BASE + ('/start27.out' if kind == '27' else '/start9b.out'), 'a'), stderr=subprocess.STDOUT)

def start_proxy(kind):
    script = 'proxy.py' if kind == '27' else 'proxy2.py'
    pidf = 'proxy.pid' if kind == '27' else 'proxy2.pid'
    logf = 'proxy.log' if kind == '27' else 'proxy2.log'
    p = subprocess.Popen(['python3', script], cwd=BASE, stdout=open(BASE + '/' + logf, 'a'), stderr=subprocess.STDOUT)
    open(BASE + '/' + pidf, 'w').write(str(p.pid))

def start_cf(kind, port):
    logf = 'cf.log' if kind == '27' else 'cf2.log'
    pidf = 'cf27.pid' if kind == '27' else 'cf9.pid'
    p = subprocess.Popen([BASE + '/cloudflared', 'tunnel', '--url', 'http://127.0.0.1:%d' % port, '--no-autoupdate'], cwd=BASE, stdout=open(BASE + '/' + logf, 'w'), stderr=subprocess.STDOUT)
    open(BASE + '/' + pidf, 'w').write(str(p.pid))

def tunnel_url(kind):
    logf = 'cf.log' if kind == '27' else 'cf2.log'
    for _ in range(45):
        try:
            t = open(BASE + '/' + logf, errors='ignore').read()
            m = re.search(r'https://[a-z0-9-]+\.trycloudflare\.com', t)
            if m:
                return m.group(0)
        except Exception:
            pass
        time.sleep(2)
    return ''

def external_health(kind, url):
    tok = TOKEN if kind == '27' else TOKEN2
    if not url:
        return False
    try:
        r = urllib.request.urlopen(url + '/r/' + tok + '/health', timeout=20)
        return r.status == 200
    except urllib.error.HTTPError as e:
        return e.code == 200
    except Exception:
        return False

def sync_core():
    try:
        out = subprocess.run(['python3', BASE + '/sync_core.py'], cwd=BASE, capture_output=True, text=True, timeout=120)
        if out.stdout.strip(): print('sync:', out.stdout.strip()[:300], flush=True)
        if out.stderr.strip(): print('sync err:', out.stderr.strip()[:200], flush=True)
    except Exception as e:
        print('sync exception:', str(e)[:150], flush=True)

def read_tunnels():
    try:
        t = json.load(open(BASE + '/tunnels.json'))
        return t.get('27', ''), t.get('9', '')
    except Exception:
        return '', ''

url27, url9 = read_tunnels()
fails = {'27': 0, '9': 0, 'cf27': 0, 'cf9': 0}
print('tunnels:', url27, url9, flush=True)
last_sync_check = 0
while True:
    try:
        # llama processes
        if not alive(BASE + '/llama27.pid'):
            print('llama27 is dead -> restart', flush=True)
            start_llama('27')
        if HAS_GPU and not alive(BASE + '/llama9.pid'):
            print('llama9 is dead -> restart', flush=True)
            start_llama('9')
        # proxies
        if not alive(BASE + '/proxy.pid'):
            print('proxy27 dead -> restart', flush=True)
            start_proxy('27')
        if not alive(BASE + '/proxy2.pid'):
            print('proxy2 dead -> restart', flush=True)
            start_proxy('9')
        # cloudflared processes
        for kind, port, pidf, loop in (('27', 18000, 'cf27.pid', None), ('9', 18001, 'cf9.pid', None)):
            if not alive(BASE + '/' + pidf):
                print('cloudflared', kind, 'dead -> restart', flush=True)
                start_cf(kind, json.load(open(BASE + '/ports.json'))['p27' if kind == '27' else 'p9'])
                u = tunnel_url(kind)
                if u:
                    if kind == '27': url27 = u
                    else: url9 = u
                fails['cf' + kind] = 0
        # external health check
        for kind, url in (('27', url27), ('9', url9)):
            if kind == '9' and not HAS_GPU:
                continue
            if not url:
                continue
            ok = external_health(kind, url)
            if ok:
                fails[kind] = 0
            else:
                fails[kind] += 1
                if fails[kind] >= 3:
                    print('tunnel', kind, 'unhealthy -> restart', flush=True)
                    fails[kind] = 0
                    try:
                        os.kill(int(open(BASE + ('/cf27.pid' if kind == '27' else '/cf9.pid')).read()), signal.SIGKILL)
                    except Exception:
                        pass
                    start_cf(kind, json.load(open(BASE + '/ports.json'))['p27' if kind == '27' else 'p9'])
                    u = tunnel_url(kind)
                    if u:
                        if kind == '27': url27 = u
                        else: url9 = u
        # persist and register when changed
        cur = read_tunnels()
        if (url27, url9) != cur:
            json.dump({'27': url27, '9': url9}, open(BASE + '/tunnels.json', 'w'))
            sync_core()
        elif time.time() - last_sync_check > 180:
            last_sync_check = time.time()
            sync_core()
        print('alive', time.strftime('%H:%M:%S'), '27=', bool(external_health('27', url27)), '9=', bool(external_health('9', url9)) if HAS_GPU else 'no-gpu', flush=True)
    except Exception as e:
        print('watchdog error:', str(e)[:200], flush=True)
    time.sleep(25)
''')

nb = {'nbformat': 4, 'nbformat_minor': 0, 'metadata': {'colab': {'provenance': []}, 'kernelspec': {'name': 'python3', 'display_name': 'Python 3'}, 'language_info': {'name': 'python'}}, 'cells': cells}
open('qwen38.ipynb', 'w').write(json.dumps(nb, ensure_ascii=False, indent=1))
print('notebook written', len(json.dumps(nb)))
