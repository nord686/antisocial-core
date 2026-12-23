import json

cells = []


def md(s):
    cells.append({'cell_type': 'markdown', 'metadata': {}, 'source': s.splitlines(True)})


def code(s):
    cells.append({'cell_type': 'code', 'metadata': {}, 'source': s.splitlines(True), 'execution_count': None, 'outputs': []})


md("""# Qwen3.8-27B local node (Colab, GPU T4 or CPU)
Downloads llama.cpp (CUDA 12.8 on GPU, CPU otherwise) + `unsloth/Qwen3.8-27B-GGUF` `Qwen3.8-27B-UD-IQ2_XS.gguf`, starts a local HTTP node behind a random path token, exposes it via Cloudflare quick tunnel (port 8765), and keeps the runtime alive.
Use the printed `NODE_BASE` URL as a `LOCAL_NODES` entry in antisocial-core.
""")

code(r'''%%bash
set -e
cd /content
echo "=== Qwen3.8 local bootstrap $(date -u) ==="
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
echo "server=$SERVER gpu=$GPU extra=$EXTRA libs=$LIBPATHS"
MODEL=model/Qwen3.8-27B-UD-IQ2_XS.gguf
THREADS=$(nproc)
echo "threads=$THREADS"
pkill -f 'llama-server' 2>/dev/null || true
sleep 1
nohup env LD_LIBRARY_PATH="$LIBPATHS:${LD_LIBRARY_PATH:-}" "$SERVER" -m "$MODEL" --host 127.0.0.1 --port 8081 -c 2048 -t "$THREADS" --parallel 1 -b 64 -ub 32 -ctk q8_0 --no-warmup $EXTRA > llama.log 2>&1 &
echo "llama pid $!"
READY=0
for i in $(seq 1 300); do
  if curl -sf http://127.0.0.1:8081/health >/dev/null 2>&1; then READY=1; echo "llama ready after ${i}x2s"; break; fi
  if grep -qiE 'out of memory|killed|error loading|failed to load|no CUDA-capable device|CUDA error' llama.log; then echo "LLAMA ERROR:"; tail -25 llama.log; fi
  if [ $((i % 15)) -eq 0 ]; then echo "waiting $i ($(date -u +%H:%M:%S))"; free -m | head -2; tail -1 llama.log; fi
  sleep 2
done
if [ "$READY" != "1" ]; then echo "NOT READY; log tail:"; tail -50 llama.log; else echo "READY"; free -m | head -2; nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader 2>/dev/null || true; fi
''')

code(r'''import secrets
token = secrets.token_hex(12)
open('/content/qwen38/path_token.txt', 'w').write(token)
proxy = r"""
import http.server, json, urllib.request, urllib.error
BASE = open('/content/qwen38/path_token.txt').read().strip()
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
            return self._send(200, {'ok': True, 'ready': True, 'model': 'qwen3.8-27b', 'label': 'Qwen3.8-27B-UD-IQ2_XS', 'phase': 'ready', 'port': 8081, 'ctx': 2048, 'service': 'colab-local-node'})
        return self._send(404, {'ok': False, 'error': 'not_found'})
    def do_POST(self):
        if not self.path.startswith(PREFIX + '/local/v1/chat/completions') and not self.path.startswith(PREFIX + '/v1/chat/completions'):
            return self._send(404, {'ok': False, 'error': 'not_found'})
        try:
            n = int(self.headers.get('content-length') or 0)
            body = self.rfile.read(min(n, 4 * 1024 * 1024))
            req = urllib.request.Request('http://127.0.0.1:8081/v1/chat/completions', data=body, headers={'content-type': 'application/json'})
            try:
                r = urllib.request.urlopen(req, timeout=900)
                data = r.read(); code = r.status
            except urllib.error.HTTPError as e:
                data = e.read(); code = e.code
            return self._send(code, data)
        except Exception as e:
            return self._send(500, {'ok': False, 'error': str(e)[:300]})
http.server.ThreadingHTTPServer(('0.0.0.0', 8765), H).serve_forever()
"""
open('/content/qwen38/proxy.py', 'w').write(proxy)
print('PATH_TOKEN=' + token)
''')

code(r'''%%bash
cd /content/qwen38
pkill -f 'proxy.py' 2>/dev/null || true
pkill -f 'cloudflared' 2>/dev/null || true
sleep 1
nohup python3 proxy.py > proxy.log 2>&1 &
sleep 2
nohup ./cloudflared tunnel --url http://127.0.0.1:8765 --no-autoupdate > cf.log 2>&1 &
if command -v ssh >/dev/null 2>&1; then
  nohup ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R 80:localhost:8765 nokey@localhost.run > lhr.log 2>&1 &
fi
CF=""; LHR=""
for i in $(seq 1 75); do
  [ -z "$CF" ] && CF=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' cf.log | head -1)
  [ -z "$LHR" ] && LHR=$(grep -oE 'https://[a-z0-9.-]+\.lhr\.life' lhr.log 2>/dev/null | head -1)
  if [ -n "$CF" ] && [ -n "$LHR" ]; then break; fi
  if [ -n "$CF" ] && ! command -v ssh >/dev/null 2>&1; then break; fi
  sleep 2
done
TOKEN=$(cat path_token.txt)
echo "PATH_TOKEN=$TOKEN"
echo "NODE_BASE_CF=$CF/r/$TOKEN"
echo "NODE_BASE_LHR=$LHR/r/$TOKEN"
echo "LOCAL_URL=http://127.0.0.1:8765/r/$TOKEN"
if [ -z "$CF" ] && [ -z "$LHR" ]; then echo "TUNNEL FAILED"; tail -20 cf.log; tail -20 lhr.log 2>/dev/null; else
  sleep 2
  [ -n "$CF" ] && { echo "cf health:"; curl -s -m 15 "$CF/r/$TOKEN/health"; echo; }
  [ -n "$LHR" ] && { echo "lhr health:"; curl -s -m 15 "$LHR/r/$TOKEN/health"; echo; }
  echo "local health:"; curl -s "http://127.0.0.1:8765/r/$TOKEN/health"; echo
fi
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
