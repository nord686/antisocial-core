import json

cells = []


def md(s):
    cells.append({'cell_type': 'markdown', 'metadata': {}, 'source': s.splitlines(True)})


def code(s):
    cells.append({'cell_type': 'code', 'metadata': {}, 'source': s.splitlines(True), 'execution_count': None, 'outputs': []})


md("""# Local big models on Colab T4: Qwen3.8-27B + Qwen3.5-9B
Runs two big local models in parallel on a free Colab GPU runtime:
- `unsloth/Qwen3.8-27B-GGUF` `Qwen3.8-27B-UD-IQ2_XS.gguf` on port 8081 -> tunnel 8765
- `unsloth/Qwen3.5-9B-GGUF` `Qwen3.5-9B-Q4_K_M.gguf` on port 8082 -> tunnel 8766
Each node has a random path token. Cloudflare quick tunnel is also started for the 27B as a fallback.
Use `NODE_BASE_LHR` and `NODE_BASE_LHR2` as `LOCAL_NODES` entries in antisocial-core.
""")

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
  SERVER=$(find . -name llama-server -type f | head -1)
  echo "gpu server=$SERVER"
  cd /content/qwen38
else
  if ! find . -maxdepth 3 -name llama-server -type f | grep -q .; then
    echo "[1] downloading llama.cpp b13654 CPU"
    curl -sSL --retry 3 -o llama.tar.gz https://github.com/ggml-org/llama.cpp/releases/download/b13654/llama-b13654-bin-ubuntu-x64.tar.gz
    tar -xzf llama.tar.gz
    SERVER=$(find . -name llama-server -type f | head -1)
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
if ! command -v ssh >/dev/null 2>&1; then
  echo "[4b] installing openssh-client"
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq openssh-client >/dev/null 2>&1 || true
fi
echo "ssh=$(command -v ssh || true)"
echo "[5] files:"; ls -lh model cloudflared 2>/dev/null | head -10
''')

code(r'''%%bash
cd /content/qwen38
GPU=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qi gpu; then GPU=1; fi
if [ "$GPU" = "1" ]; then
  SERVER=$(find gpu -name llama-server -type f | head -1)
  EXTRA="-ngl 99"
else
  SERVER=$(find . -maxdepth 3 -name llama-server -type f | head -1)
  EXTRA=""
fi
LIBPATHS=$(dirname "$SERVER")
for d in $(find /content/qwen38 -name '*.so*' -printf '%h\n' 2>/dev/null | sort -u); do LIBPATHS="$LIBPATHS:$d"; done
echo "server=$SERVER gpu=$GPU extra=$EXTRA"
MODEL=model/Qwen3.8-27B-UD-IQ2_XS.gguf
THREADS=$(nproc)
pkill -f '[l]lama-server' 2>/dev/null || true
sleep 2
nohup env LD_LIBRARY_PATH="$LIBPATHS:${LD_LIBRARY_PATH:-}" "$SERVER" -m "$MODEL" --host 127.0.0.1 --port 8081 -c 2048 -t "$THREADS" --parallel 1 -b 64 -ub 32 -ctk q8_0 --no-warmup $EXTRA > llama.log 2>&1 &
echo "llama27 pid $!"
READY=0
for i in $(seq 1 300); do
  if curl -sf http://127.0.0.1:8081/health >/dev/null 2>&1; then READY=1; echo "llama27 ready after ${i}x2s"; break; fi
  if grep -qiE 'out of memory|killed|error loading|failed to load|no CUDA-capable device|CUDA error' llama.log; then echo "LLAMA27 ERROR:"; tail -25 llama.log; fi
  if [ $((i % 20)) -eq 0 ]; then echo "waiting27 $i ($(date -u +%H:%M:%S))"; tail -1 llama.log; fi
  sleep 2
done
if [ "$READY" != "1" ]; then echo "27B NOT READY:"; tail -50 llama.log; else echo "READY27"; fi
nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null || true
''')

code(r'''%%bash
cd /content/qwen38
GPU=0
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L 2>/dev/null | grep -qi gpu; then GPU=1; fi
if [ "$GPU" != "1" ]; then echo "SKIP 9B (no GPU)"; exit 0; fi
if [ ! -f model/Qwen3.5-9B-Q4_K_M.gguf ]; then echo "SKIP 9B (model file missing)"; exit 0; fi
SERVER=$(find gpu -name llama-server -type f | head -1)
LIBPATHS=$(dirname "$SERVER")
for d in $(find /content/qwen38 -name '*.so*' -printf '%h\n' 2>/dev/null | sort -u); do LIBPATHS="$LIBPATHS:$d"; done
THREADS=$(nproc)
echo "starting Qwen3.5-9B on port 8082"
nohup env LD_LIBRARY_PATH="$LIBPATHS:${LD_LIBRARY_PATH:-}" "$SERVER" -m model/Qwen3.5-9B-Q4_K_M.gguf --host 127.0.0.1 --port 8082 -c 2048 -t "$THREADS" --parallel 1 -b 64 -ub 32 -ctk q8_0 --no-warmup -ngl 99 > llama9b.log 2>&1 &
echo "llama9 pid $!"
READY=0
for i in $(seq 1 200); do
  if curl -sf http://127.0.0.1:8082/health >/dev/null 2>&1; then READY=1; echo "llama9 ready after ${i}x2s"; break; fi
  if grep -qiE 'out of memory|killed|error loading|failed to load|CUDA error' llama9b.log; then echo "LLAMA9 ERROR:"; tail -20 llama9b.log; fi
  if [ $((i % 15)) -eq 0 ]; then echo "waiting9 $i"; tail -1 llama9b.log; fi
  sleep 2
done
if [ "$READY" != "1" ]; then echo "9B NOT READY:"; tail -40 llama9b.log; else echo "READY9"; fi
nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null || true
''')

code(r'''import secrets, json
token = secrets.token_hex(12)
token2 = secrets.token_hex(12)
p27 = 18000 + secrets.randbelow(3000)
p9 = p27 + 1
json.dump({'p27': p27, 'p9': p9}, open('/content/qwen38/ports.json', 'w'))
open('/content/qwen38/path_token.txt', 'w').write(token)
open('/content/qwen38/path_token2.txt', 'w').write(token2)

PROXY = r"""
import http.server, json, urllib.request, urllib.error
BASE = open('{TOKEN_FILE}').read().strip()
PREFIX = '/r/' + BASE
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *a): pass
    def _send(self, code, data):
        if isinstance(data, (dict, list)): data = json.dumps(data).encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.path.startswith(PREFIX + '/health') or self.path == PREFIX + '/' or self.path == PREFIX + '/local/info':
            return self._send(200, {{'ok': True, 'ready': True, 'model': '{MODEL}', 'label': '{LABEL}', 'phase': 'ready', 'port': {UPSTREAM}, 'ctx': 2048, 'service': 'colab-local-node'}})
        return self._send(404, {{'ok': False, 'error': 'not_found'}})
    def do_POST(self):
        if not self.path.startswith(PREFIX + '/local/v1/chat/completions') and not self.path.startswith(PREFIX + '/v1/chat/completions'):
            return self._send(404, {{'ok': False, 'error': 'not_found'}})
        try:
            n = int(self.headers.get('content-length') or 0)
            body = self.rfile.read(min(n, 4 * 1024 * 1024))
            req = urllib.request.Request('http://127.0.0.1:{UPSTREAM}/v1/chat/completions', data=body, headers={{'content-type': 'application/json'}})
            try:
                r = urllib.request.urlopen(req, timeout=900)
                data = r.read(); code = r.status
            except urllib.error.HTTPError as e:
                data = e.read(); code = e.code
            return self._send(code, data)
        except Exception as e:
            return self._send(500, {{'ok': False, 'error': str(e)[:300]}})
http.server.ThreadingHTTPServer(('0.0.0.0', {LISTEN}), H).serve_forever()
"""
open('/content/qwen38/proxy.py', 'w').write(PROXY.format(TOKEN_FILE='/content/qwen38/path_token.txt', MODEL='qwen3.8-27b', LABEL='Qwen3.8-27B-UD-IQ2_XS', UPSTREAM=8081, LISTEN=p27))
open('/content/qwen38/proxy2.py', 'w').write(PROXY.format(TOKEN_FILE='/content/qwen38/path_token2.txt', MODEL='qwen3.5-9b', LABEL='Qwen3.5-9B-Q4_K_M', UPSTREAM=8082, LISTEN=p9))
print('PATH_TOKEN=' + token)
print('PATH_TOKEN2=' + token2)
''')

code(r'''%%bash
cd /content/qwen38
PORT27=$(python3 -c "import json;print(json.load(open('ports.json'))['p27'])")
PORT9=$(python3 -c "import json;print(json.load(open('ports.json'))['p9'])")
echo "ports $PORT27 $PORT9"
nohup python3 proxy.py > proxy.log 2>&1 &
sleep 1
if [ -f proxy2.py ]; then nohup python3 proxy2.py > proxy2.log 2>&1 & fi
sleep 1
nohup ./cloudflared tunnel --url http://127.0.0.1:$PORT27 --no-autoupdate > cf.log 2>&1 &
if command -v ssh >/dev/null 2>&1; then
  nohup ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R 80:localhost:$PORT27 nokey@localhost.run > lhr.log 2>&1 &
  nohup ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R 80:localhost:$PORT9 nokey@localhost.run > lhr2.log 2>&1 &
fi
CF=""; LHR=""; LHR2=""
for i in $(seq 1 75); do
  [ -z "$CF" ] && CF=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' cf.log | head -1)
  [ -z "$LHR" ] && LHR=$(grep -oE 'https://[a-z0-9.-]+\.lhr\.life' lhr.log 2>/dev/null | head -1)
  [ -z "$LHR2" ] && LHR2=$(grep -oE 'https://[a-z0-9.-]+\.lhr\.life' lhr2.log 2>/dev/null | head -1)
  if [ -n "$LHR" ] && [ -n "$LHR2" ]; then break; fi
  sleep 2
done
TOKEN=$(cat path_token.txt)
TOKEN2=$(cat path_token2.txt)
echo "PATH_TOKEN=$TOKEN"
echo "PATH_TOKEN2=$TOKEN2"
echo "NODE_BASE_LHR=$LHR/r/$TOKEN"
echo "NODE_BASE_LHR2=$LHR2/r/$TOKEN2"
echo "NODE_BASE_CF=$CF/r/$TOKEN"
echo "LOCAL_URL=http://127.0.0.1:$PORT27/r/$TOKEN"
if [ -n "$LHR" ]; then echo "lhr health:"; curl -s -m 20 "$LHR/r/$TOKEN/health"; echo; fi
if [ -n "$LHR2" ]; then echo "lhr2 health:"; curl -s -m 20 "$LHR2/r/$TOKEN2/health"; echo; fi
echo "local health 27:"; curl -s -m 10 "http://127.0.0.1:$PORT27/r/$TOKEN/health"; echo
echo "local health 9:"; curl -s -m 10 "http://127.0.0.1:$PORT9/r/$TOKEN2/health"; echo
if [ -z "$LHR" ]; then echo "LHR FAILED:"; tail -15 lhr.log 2>/dev/null; fi
if [ -z "$LHR2" ]; then echo "LHR2 FAILED:"; tail -15 lhr2.log 2>/dev/null; fi
''')

code(r'''import time
print("KEEPALIVE START (runtime stays active while this cell runs)", flush=True)
while True:
    time.sleep(120)
    print("alive", time.strftime("%H:%M:%S"), flush=True)
''')

nb = {'nbformat': 4, 'nbformat_minor': 0, 'metadata': {'colab': {'provenance': []}, 'kernelspec': {'name': 'python3', 'display_name': 'Python 3'}, 'language_info': {'name': 'python'}}, 'cells': cells}
open('colab/qwen38.ipynb', 'w').write(json.dumps(nb, ensure_ascii=False, indent=1))
print('notebook written', len(json.dumps(nb)))
