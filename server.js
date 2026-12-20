// samp-web-compiler — créditos: DylanFonseca
const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const { spawn } = require('child_process');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const COMPILER_DIR = path.join(ROOT, 'compiler');
const PAWNCC = path.join(COMPILER_DIR, 'pawncc');
const INCLUDE_DIR = path.join(ROOT, 'include');

const MAX_CODE_BYTES = 512 * 1024; // 512 KB de código
const COMPILE_TIMEOUT_MS = 15000;
const MAX_CONCURRENT = 3;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 20; // compilações por minuto por IP

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public')));

// ---------- rate limit simples em memória ----------
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_MAX;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    const fresh = list.filter((t) => now - t < RATE_WINDOW_MS);
    if (fresh.length) hits.set(ip, fresh);
    else hits.delete(ip);
  }
}, RATE_WINDOW_MS).unref();

// ---------- segurança: impede ler arquivos fora da pasta include ----------
// O pawncc aceita #include com caminho absoluto ou "..", o que vazaria
// arquivos do servidor nas mensagens de erro.
function findUnsafeInclude(code) {
  const re = /^\s*#\s*(?:try)?include\s*[<"]([^>"\r\n]+)[>"]/gim;
  let m;
  while ((m = re.exec(code))) {
    const target = m[1].trim();
    if (target.includes('..') || target.startsWith('/') || target.startsWith('\\') || /^[a-zA-Z]:/.test(target)) {
      return target;
    }
  }
  if (/^\s*#\s*file\b/im.test(code)) return '#file';
  return null;
}

let running = 0;

function runPawncc(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(PAWNCC, args, {
      cwd,
      env: { ...process.env, LD_LIBRARY_PATH: COMPILER_DIR },
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, COMPILE_TIMEOUT_MS);
    const grab = (d) => {
      if (output.length < 200000) output += d.toString();
    };
    child.stdout.on('data', grab);
    child.stderr.on('data', grab);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, output: 'Não consegui executar o pawncc: ' + err.message, timedOut: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

function parseDiagnostics(output) {
  const out = [];
  const re = /^.*?\((\d+)\)\s*:\s*(warning|error|fatal error)\s+(\d+):\s*(.*)$/gim;
  let m;
  while ((m = re.exec(output))) {
    out.push({
      line: Number(m[1]),
      type: m[2].toLowerCase().includes('error') ? 'error' : 'warning',
      code: m[3],
      message: m[4].trim(),
    });
  }
  return out;
}

app.post('/api/compile', async (req, res) => {
  const ip = req.ip;
  if (rateLimited(ip)) {
    return res.status(429).json({ ok: false, output: 'Muitas compilações seguidas. Espere um minuto e tente de novo.' });
  }

  const code = req.body && req.body.code;
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ ok: false, output: 'Cole ou escreva algum código antes de compilar.' });
  }
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    return res.status(413).json({ ok: false, output: 'O código passou de 512 KB.' });
  }
  const unsafe = findUnsafeInclude(code);
  if (unsafe) {
    return res.status(400).json({
      ok: false,
      output: `Include não permitido: ${unsafe}\nUse só nomes simples, como #include <a_samp>.`,
    });
  }
  if (running >= MAX_CONCURRENT) {
    return res.status(503).json({ ok: false, output: 'Servidor ocupado. Tente de novo em alguns segundos.' });
  }

  const opts = req.body.options || {};
  const debug = [0, 1, 2, 3].includes(Number(opts.debug)) ? Number(opts.debug) : 3;

  running++;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pwn-' + crypto.randomBytes(4).toString('hex') + '-'));
  try {
    const src = path.join(dir, 'gamemode.pwn');
    const amx = path.join(dir, 'gamemode.amx');
    await fs.writeFile(src, code, 'utf8');

    const args = ['gamemode.pwn', '-i' + INCLUDE_DIR, '-ogamemode.amx', '-d' + debug];
    if (opts.semicolons) args.push('-;+');
    if (opts.parens) args.push('-(+');

    const result = await runPawncc(args, dir);
    const output = result.output.split(dir + path.sep).join('').split(dir).join('').trim();

    let amxB64 = null;
    let size = 0;
    try {
      const buf = await fs.readFile(amx);
      size = buf.length;
      amxB64 = buf.toString('base64');
    } catch (_) {
      /* sem .amx = falhou */
    }

    const diagnostics = parseDiagnostics(output);
    const ok = !result.timedOut && result.code === 0 && !!amxB64;

    res.json({
      ok,
      timedOut: result.timedOut,
      output: result.timedOut ? 'A compilação demorou demais e foi cancelada.' : output,
      diagnostics,
      size,
      amx: ok ? amxB64 : null,
    });
  } catch (err) {
    res.status(500).json({ ok: false, output: 'Erro interno: ' + err.message });
  } finally {
    running--;
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

app.get('/api/health', async (_req, res) => {
  try {
    await fs.access(PAWNCC);
    const includes = (await fs.readdir(INCLUDE_DIR)).filter((f) => f.endsWith('.inc'));
    res.json({ ok: true, includes });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`samp-web-compiler rodando na porta ${PORT}`);
});
