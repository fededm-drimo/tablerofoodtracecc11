// Vercel Serverless Function: POST /api/report-bug
// Recibe el formulario "Reportar un problema" del cronograma de FoodTrace,
// crea el ticket en Jira (proyecto FT1) y avisa por mail a Drimo.
//
// Variables de entorno (se cargan en Vercel > Settings > Environment Variables;
// los valores NO van en el repo). Se aceptan los nombres alternativos de la derecha.
//   JIRA_BASE_URL   (JIRA_URL, JIRA_HOST, JIRA_SITE)            por defecto https://drimo.atlassian.net
//   JIRA_EMAIL      (JIRA_USER, JIRA_USER_EMAIL, JIRA_USERNAME, ATLASSIAN_EMAIL)
//   JIRA_API_TOKEN  (JIRA_TOKEN, ATLASSIAN_API_TOKEN)
//   RESEND_API_KEY  o  SENDGRID_API_KEY                           proveedor de mail
//   REPORT_FROM     (MAIL_FROM, EMAIL_FROM, RESEND_FROM)          remitente verificado en el proveedor
//   REPORT_TO       opcional, lista separada por comas; por defecto Federico y Jorge
//   JIRA_PROJECT_KEY opcional, por defecto FT1

const DEFAULT_TO = ['federico.demaio@drimo.com', 'jorge.rivera@drimo.com'];
const MAX_FILE_BYTES = 3 * 1024 * 1024;

function env(...names) {
  for (const n of names) {
    const v = process.env[n];
    if (v && String(v).trim()) return String(v).trim();
  }
  return '';
}

function cfg() {
  let base = env('JIRA_BASE_URL', 'JIRA_URL', 'JIRA_HOST', 'JIRA_SITE') || 'https://drimo.atlassian.net';
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
  return {
    base: base.replace(/\/+$/, ''),
    email: env('JIRA_EMAIL', 'JIRA_USER', 'JIRA_USER_EMAIL', 'JIRA_USERNAME', 'ATLASSIAN_EMAIL'),
    token: env('JIRA_API_TOKEN', 'JIRA_TOKEN', 'ATLASSIAN_API_TOKEN'),
    project: env('JIRA_PROJECT_KEY') || 'FT1',
    resend: env('RESEND_API_KEY'),
    sendgrid: env('SENDGRID_API_KEY'),
    from: env('REPORT_FROM', 'MAIL_FROM', 'EMAIL_FROM', 'RESEND_FROM'),
    to: (env('REPORT_TO') ? env('REPORT_TO').split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_TO),
  };
}

const clean = (v, max) => String(v == null ? '' : v).replace(/\r/g, '').trim().slice(0, max);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isEmail = (s) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);

function jiraHeaders(c, extra) {
  const auth = Buffer.from(c.email + ':' + c.token).toString('base64');
  return Object.assign({ Authorization: 'Basic ' + auth, Accept: 'application/json' }, extra || {});
}

// Verifica el código de la historia contra Jira para sugerir si es un error o un cambio de alcance.
async function classify(c, code) {
  if (!/^FT1-\d{1,4}$/.test(code)) return { clasificacion: 'cambio-de-alcance', detalle: 'Sin historia asociada.' };
  try {
    const r = await fetch(c.base + '/rest/api/2/issue/' + code + '?fields=status,summary', { headers: jiraHeaders(c) });
    if (!r.ok) return { clasificacion: 'cambio-de-alcance', detalle: code + ' no se encontró en Jira.' };
    const j = await r.json();
    const cat = j && j.fields && j.fields.status && j.fields.status.statusCategory && j.fields.status.statusCategory.key;
    const st = j && j.fields && j.fields.status && j.fields.status.name;
    const sum = j && j.fields && j.fields.summary;
    if (cat === 'done') return { clasificacion: 'posible-bug', detalle: code + ' (' + sum + ') está en estado ' + st + ': si el criterio no se cumple, es un posible error.' };
    return { clasificacion: 'en-desarrollo', detalle: code + ' (' + sum + ') todavía está en estado ' + st + ' (en desarrollo).' };
  } catch (e) {
    return { clasificacion: 'cambio-de-alcance', detalle: 'No se pudo verificar ' + code + ' en Jira.' };
  }
}

function noformat(s) {
  return '{noformat}\n' + String(s).replace(/\{noformat\}/gi, '') + '\n{noformat}';
}

async function createIssue(c, d, cls) {
  const lines = [
    'Reporte cargado desde el formulario del cronograma de FoodTrace (Control de Cambios 1.1).',
    '',
    '*Reportado por:* ' + d.nombre + ' (' + d.email + ')',
    '*Entrega afectada:* ' + (d.entregaNombre || 'No indicada'),
    '*Historia indicada:* ' + (d.historiaCodigo || 'No indicada'),
    '*Clasificación sugerida (a confirmar por Drimo):* ' + cls.clasificacion + ' - ' + cls.detalle,
    '',
    '*Descripción*',
    noformat(d.descripcion),
  ];
  if (d.criterioNoCumplido) lines.push('', '*Criterio de aceptación que no se cumple*', noformat(d.criterioNoCumplido));
  const body = {
    fields: {
      project: { key: c.project },
      issuetype: { id: '10554' }, // Error
      summary: '[FORM] ' + d.titulo,
      description: lines.join('\n'),
      labels: ['formulario', cls.clasificacion],
    },
  };
  let r = await fetch(c.base + '/rest/api/2/issue', {
    method: 'POST',
    headers: jiraHeaders(c, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!r.ok && r.status === 400) {
    // Si el tipo "Error" por id no aplica, reintenta por nombre y sin etiquetas.
    body.fields.issuetype = { name: 'Error' };
    delete body.fields.labels;
    r = await fetch(c.base + '/rest/api/2/issue', { method: 'POST', headers: jiraHeaders(c, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
  }
  if (!r.ok) throw new Error('jira-' + r.status);
  const j = await r.json();
  return j.key;
}

async function attach(c, key, adj) {
  const buf = Buffer.from(adj.base64, 'base64');
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: adj.tipo }), adj.nombre);
  const r = await fetch(c.base + '/rest/api/2/issue/' + key + '/attachments', {
    method: 'POST',
    headers: jiraHeaders(c, { 'X-Atlassian-Token': 'no-check' }),
    body: fd,
  });
  return r.ok;
}

async function sendMail(c, d, cls, key) {
  const subject = '[FoodTrace] Nuevo reporte' + (key ? ' ' + key : '') + ': ' + d.titulo;
  const row = (k, v) => '<tr><td style="padding:4px 12px 4px 0;color:#555;vertical-align:top"><b>' + k + '</b></td><td style="padding:4px 0">' + v + '</td></tr>';
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">' +
    '<p>Llegó un reporte desde el cronograma de FoodTrace.</p><table>' +
    row('Ticket', key ? esc(key) + ' (' + esc(c.base) + '/browse/' + esc(key) + ')' : 'No se pudo crear en Jira: cargarlo a mano') +
    row('Reportado por', esc(d.nombre) + ' (' + esc(d.email) + ')') +
    row('Entrega', esc(d.entregaNombre || 'No indicada')) +
    row('Historia', esc(d.historiaCodigo || 'No indicada')) +
    row('Clasificación sugerida', esc(cls.clasificacion) + ' - ' + esc(cls.detalle)) +
    row('Título', esc(d.titulo)) +
    row('Descripción', esc(d.descripcion).replace(/\n/g, '<br>')) +
    (d.criterioNoCumplido ? row('Criterio que no se cumple', esc(d.criterioNoCumplido).replace(/\n/g, '<br>')) : '') +
    '</table></div>';
  const text = [
    'Llegó un reporte desde el cronograma de FoodTrace.',
    'Ticket: ' + (key ? c.base + '/browse/' + key : 'no se pudo crear en Jira, cargarlo a mano'),
    'Reportado por: ' + d.nombre + ' (' + d.email + ')',
    'Entrega: ' + (d.entregaNombre || 'No indicada'),
    'Historia: ' + (d.historiaCodigo || 'No indicada'),
    'Clasificación sugerida: ' + cls.clasificacion + ' - ' + cls.detalle,
    'Título: ' + d.titulo,
    'Descripción: ' + d.descripcion,
    d.criterioNoCumplido ? 'Criterio que no se cumple: ' + d.criterioNoCumplido : '',
  ].filter(Boolean).join('\n');

  if (c.resend) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + c.resend, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: c.from || 'FoodTrace <onboarding@resend.dev>', to: c.to, reply_to: d.email, subject, html, text }),
    });
    if (!r.ok) { const t = await r.text().catch(() => ''); const err = new Error('Resend ' + r.status + ' ' + t.slice(0, 300)); throw err; }
    return true;
  }
  if (c.sendgrid && c.from) {
    const r = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + c.sendgrid, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: c.to.map((email) => ({ email })) }],
        from: { email: c.from.replace(/^.*<|>$/g, '') },
        reply_to: { email: d.email },
        subject,
        content: [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }],
      }),
    });
    if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('SendGrid ' + r.status + ' ' + t.slice(0, 300)); }
    return true;
  }
  throw new Error('Sin proveedor de mail configurado (falta RESEND_API_KEY o SENDGRID_API_KEY + REPORT_FROM)');
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'method' }); }

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b || typeof b !== 'object') return res.status(400).json({ error: 'body' });

  const d = {
    nombre: clean(b.nombre, 120),
    email: clean(b.email, 160),
    entregaKey: clean(b.entregaKey, 40),
    entregaNombre: clean(b.entregaNombre, 120),
    titulo: clean(b.titulo, 160).replace(/\n/g, ' '),
    descripcion: clean(b.descripcion, 6000),
    historiaCodigo: clean(b.historiaCodigo, 20).toUpperCase(),
    criterioNoCumplido: clean(b.criterioNoCumplido, 3000),
  };
  if (!d.nombre || !isEmail(d.email) || !d.titulo || !d.descripcion) return res.status(400).json({ error: 'campos' });

  let adj = null;
  if (b.adjunto && b.adjunto.base64) {
    const tipo = clean(b.adjunto.tipo, 60);
    const nombre = clean(b.adjunto.nombre, 120).replace(/[^\w.\- ]/g, '_') || 'captura';
    const size = Math.floor((String(b.adjunto.base64).length * 3) / 4);
    if (/^image\/(png|jpe?g|gif|webp)$/i.test(tipo) && size <= MAX_FILE_BYTES) adj = { tipo, nombre, base64: String(b.adjunto.base64) };
  }

  const c = cfg();
  if (!c.email || !c.token) {
    console.error('report-bug: faltan JIRA_EMAIL / JIRA_API_TOKEN');
    return res.status(500).json({ error: 'config' });
  }

  const cls = await classify(c, d.historiaCodigo);

  let key = null;
  try {
    key = await createIssue(c, d, cls);
    if (adj) { try { await attach(c, key, adj); } catch (e) { console.error('report-bug: adjunto', e.message); } }
  } catch (e) {
    console.error('report-bug: jira', e.message);
  }

  let emailSent = false;
  let mailError = null;
  try { emailSent = await sendMail(c, d, cls, key); } catch (e) { mailError = String(e.message || e).slice(0, 300); console.error('report-bug: mail', mailError); }

  if (!key && !emailSent) return res.status(502).json({ error: 'envio' });
  return res.status(200).json({ ok: true, issueKey: key, clasificacion: cls.clasificacion, emailSent, mailError });
};
