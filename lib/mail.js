'use strict';
/**
 * Minimal SMTP sender (no dependencies) + email settings helpers.
 * Supports plain SMTP and STARTTLS / implicit TLS, AUTH LOGIN
 * (username + password / Gmail app password). Resend and SendGrid also
 * work through this path via their SMTP hosts (smtp.resend.com /
 * smtp.sendgrid.net).
 * If email is not configured, callers degrade honestly — the
 * forgot-password flow reports "email not set up" instead of faking a send.
 */
const net = require('net');
const tls = require('tls');
const { getSetting, setSetting } = require('./db');

function emailConfig() {
  return {
    host: getSetting('smtp_host', ''),
    port: Number(getSetting('smtp_port', '587')) || 587,
    user: getSetting('smtp_user', ''),
    pass: getSetting('smtp_pass', ''),
    from: getSetting('smtp_from', ''),
    secure: getSetting('smtp_secure', 'starttls'), // 'starttls' | 'tls' | 'none'
  };
}
function emailConfigured() {
  const c = emailConfig();
  return Boolean(c.host && c.from);
}
function saveEmailConfig(c) {
  // Strict field types: String({}) stored "[object Object]" as the SMTP
  // host and reported email "configured" (round-3 type fuzz). Validate
  // everything before saving anything; returns {ok} or {error}.
  c = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
  for (const k of ['host', 'user', 'pass', 'from', 'secure']) {
    if (c[k] !== undefined && typeof c[k] !== 'string') return { error: `Email ${k} must be text` };
  }
  let port;
  if (c.port !== undefined && c.port !== '') {
    port = typeof c.port === 'number' ? c.port
      : (typeof c.port === 'string' && /^\d+$/.test(c.port.trim()) ? Number(c.port.trim()) : NaN);
    if (port === 0) port = undefined; // cleared field = keep existing
    else if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'SMTP port must be a whole number between 1 and 65535' };
  }
  if (c.secure !== undefined && c.secure !== '' && !['starttls', 'tls', 'none'].includes(c.secure))
    return { error: 'SMTP security must be starttls, tls or none' };
  if (c.host !== undefined) setSetting('smtp_host', c.host.trim());
  if (port !== undefined) setSetting('smtp_port', String(port));
  if (c.user !== undefined) setSetting('smtp_user', c.user.trim());
  if (c.pass) setSetting('smtp_pass', c.pass); // blank = keep existing
  if (c.from !== undefined) setSetting('smtp_from', c.from.trim());
  if (c.secure !== undefined && c.secure !== '') setSetting('smtp_secure', c.secure);
  return { ok: true };
}

function smtpSend(cfg, { from, to, subject, text }) {
  return new Promise((resolve, reject) => {
    let socket = null;
    let buffer = '';
    const timeout = setTimeout(() => done(new Error('SMTP timeout')), 20000);
    let finished = false;
    function done(err) {
      if (finished) return; finished = true;
      clearTimeout(timeout);
      try { if (socket) socket.destroy(); } catch (_) {}
      if (err) reject(err); else resolve(true);
    }
    function write(line) { socket.write(line + '\r\n'); }

    // Command plan: each entry runs when the previous server reply arrives.
    const plan = [];
    plan.push(() => write('EHLO poloviral'));
    if (cfg.secure === 'starttls') {
      plan.push(() => write('STARTTLS'));
      plan.push(() => { // upgrade then EHLO again
        const plain = socket;
        plain.removeAllListeners('data');
        socket = tls.connect({ socket: plain, servername: cfg.host }, () => {
          socket.on('data', onData);
          write('EHLO poloviral');
        });
        socket.on('error', (e) => done(new Error('TLS error: ' + e.message)));
      });
    }
    if (cfg.user) {
      plan.push(() => write('AUTH LOGIN'));
      plan.push(() => write(Buffer.from(cfg.user).toString('base64')));
      plan.push(() => write(Buffer.from(cfg.pass || '').toString('base64')));
    }
    plan.push(() => write(`MAIL FROM:<${from}>`));
    plan.push(() => write(`RCPT TO:<${to}>`));
    plan.push(() => write('DATA'));
    plan.push(() => {
      socket.write(`From: PoloViral <${from}>\r\nTo: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n.\r\n`);
    });
    plan.push(() => { write('QUIT'); done(null); });

    let step = -1; // -1 = waiting for greeting
    function onReply(code, line) {
      if (code >= 400) return done(new Error(`SMTP error ${code}: ${line}`));
      step++;
      const fn = plan[step];
      if (fn) fn();
      else done(null);
    }
    function onData(chunk) {
      buffer += chunk.toString('utf8');
      if (buffer.length > 65536) return done(new Error('SMTP reply too large')); // flooding server must not grow memory unbounded
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
        const m = line.match(/^(\d{3})([ ]|$)/);
        if (m) onReply(parseInt(m[1], 10), line);
      }
    }
    if (cfg.secure === 'tls') {
      socket = tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host });
    } else {
      socket = net.connect({ host: cfg.host, port: cfg.port });
    }
    socket.on('data', onData);
    socket.on('error', (e) => done(new Error('SMTP connection error: ' + e.message)));
  });
}

async function sendEmail(to, subject, text) {
  const cfg = emailConfig();
  if (!emailConfigured()) throw new Error('Email is not configured');
  return smtpSend(cfg, { from: cfg.from, to, subject, text });
}

module.exports = { emailConfig, emailConfigured, saveEmailConfig, sendEmail };
