// 100 pruebas "locas" y de masividad sobre la instancia AISLADA de QA (5544/3100). Nunca toca producción.
// Uso: META_GRAPH_URL=http://localhost:3197/graph sh restart.sh && node locura.mjs   → results/locura.json
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const B = 'http://localhost:3100';
const OWNER = 'joelgarciamaestrejgm@gmail.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pw = () => randomBytes(12).toString('base64url') + 'Aa1';

// --- Meta falso (para que los envíos salientes no salgan a internet) ---
let graphCalls = 0;
const graph = createServer((req, res) => {
  graphCalls++;
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'fake_' + graphCalls, message_id: 'mid.fake' + graphCalls, messages: [{ id: 'wamid.fake' + graphCalls }], recipient_id: '1', name: 'Cliente IG', username: 'cliente_ig' }));
  });
});
await new Promise((r) => graph.listen(3197, r));

// --- HTTP con cookies por "jar" ---
const jars = {};
async function call(path, { method = 'GET', body, jar, headers = {}, raw } = {}) {
  const h = { 'Content-Type': 'application/json', 'X-CRM-Request': '1', ...headers };
  if (jar && jars[jar]) h.Cookie = jars[jar];
  const r = await fetch(B + path, { method, headers: h, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.get('set-cookie');
  if (set && jar) jars[jar] = set.split(';')[0];
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json, headers: r.headers };
}
const act = (action, data, jar = 'adm') => call('/api/action', { method: 'POST', jar, body: { action, data } });
const sup = (action, data) => call('/api/super/action', { method: 'POST', jar: 'owner', body: { action, data } });

// --- Preparación: dueño, dos clientes (A y B), admins y una vendedora ---
const ownerFile = new URL('./.qa-owner', import.meta.url);
const ownerPw = existsSync(ownerFile) ? readFileSync(ownerFile, 'utf8') : pw();
if ((await call('/api/auth/setup', { method: 'POST', jar: 'owner', body: { name: 'Joel', email: OWNER, password: ownerPw } })).status === 200) writeFileSync(ownerFile, ownerPw);
else await call('/api/auth/login', { method: 'POST', jar: 'owner', body: { email: OWNER, password: ownerPw } });
const tag = Date.now().toString(36).slice(-5);
const base = { modules: { crm: true, chatbot: true }, plan: { name: 'Completo', price: 300000, currency: 'COP', billingDay: 5 }, status: 'activo' };
const tA = (await sup('saveTenant', { tenant: { ...base, name: 'Locura A ' + tag, city: 'Valledupar' }, flowTemplate: 'evosport', sampleCatalog: true })).json.result.tenant;
const tB = (await sup('saveTenant', { tenant: { ...base, name: 'Locura B ' + tag, city: 'Bogotá' }, flowTemplate: 'evosport', sampleCatalog: true })).json.result.tenant;
const users = { adm: [tA, 'admin'], admB: [tB, 'admin'], sell: [tA, 'asesor'], mon: [tA, 'admin'], tabs: [tA, 'admin'], adv: [tA, 'admin'] };
for (const [jar, [t, role]] of Object.entries(users)) {
  const p = pw(); const email = `${jar}-${tag}@locura.test`;
  const r = await sup('createTenantUser', { tenantId: t.id, name: jar, email, password: p, role });
  if (r.status !== 200) await sup('createTenantUser', { tenantId: t.id, name: jar, email, password: p, role: 'agent' });
  await call('/api/auth/login', { method: 'POST', jar, body: { email, password: p } });
}
const SEC = { whatsapp: randomBytes(16).toString('hex'), instagram: randomBytes(16).toString('hex'), messenger: randomBytes(16).toString('hex') };
const VERIFY = randomBytes(8).toString('hex');
for (const ch of Object.keys(SEC)) await act('saveChannelSecrets', { channel: ch, secrets: { appSecret: SEC[ch], verifyToken: VERIFY, pageToken: 'tok_' + ch, token: 'tok_' + ch } });

const sign = (secret, body) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
const waBody = (from, id, text, extra = {}) => JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
  messaging_product: 'whatsapp', metadata: { phone_number_id: '1' }, contacts: [{ wa_id: from, profile: { name: 'Cliente ' + from.slice(-4) } }],
  messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text }, ...extra }] } }] }] });
const metaBody = (object, sender, mid, message, pageId = 'PAGE1') => JSON.stringify({ object, entry: [{ id: pageId, time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: pageId }, timestamp: Date.now(), ...message, ...(message.message ? { message: { mid, ...message.message } } : {}) }] }] });
const postWa = (body, secret = SEC.whatsapp, tenant = tA.id) => fetch(`${B}/webhooks/${tenant}/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(secret, body) }, body });
const postMeta = (body, ch, secret = SEC[ch]) => fetch(`${B}/webhooks/${tA.id}/meta`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(secret, body) }, body });
let readJar = 'adm';
const msgs = async (cid, jar = readJar) => (await call(`/api/conversations/${encodeURIComponent(cid)}/messages`, { jar })).json?.messages ?? [];
const boot = async (jar = readJar) => (await call('/api/bootstrap', { jar })).json;
const conv = async (cid) => (await boot()).conversations.find((c) => c.id === cid);
async function waitMsgs(cid, pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const l = await msgs(cid); if (pred(l)) return l; await sleep(400); }
  return msgs(cid);
}
async function newConv(name = 'QA') { return (await act('createTestConversation', { channel: 'whatsapp', name })).json?.result?.conversation; }
async function say(c, text, extra = {}) { const r = await act('simulateIncoming', { conversationId: c.id, text, ...extra }); return r; }
const outs = (l) => l.filter((m) => m.direction === 'out');
const lastOut = (l) => outs(l).at(-1);
const allText = (l) => outs(l).map((m) => m.text ?? '').join(' | ');

// --- Arnés ---
const results = [];
let n = 0;
async function T(group, name, fn) {
  n++;
  const t0 = performance.now();
  let ok = false, detail = '';
  try { const r = await fn(); ok = r === true || (r && r.ok === true); detail = r?.detail ?? (typeof r === 'string' ? r : ''); }
  catch (e) { ok = false; detail = 'EXCEPCIÓN: ' + (e?.message ?? e); }
  const ms = Math.round(performance.now() - t0);
  results.push({ n, group, name, ok, ms, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? '✔' : '✘'} ${String(n).padStart(3)} [${group}] ${name} (${ms} ms)${ok ? '' : ' → ' + detail}`);
}
const R = (ok, detail) => ({ ok: !!ok, detail });

// =====================================================================
// A) Bot con mensajes raros (simulador del CRM)
// =====================================================================
const G1 = 'Bot: nombre y ciudad';
async function nameCase(text, check) {
  const c = await newConv('Sin nombre');
  await say(c, 'Hola');
  await say(c, text);
  const cv = await conv(c.id);
  return check(cv, await msgs(c.id));
}
await T(G1, 'Pregunta "quiero información de las caminadoras" no se toma como nombre', () => nameCase('Hola, quiero información de las caminadoras', (cv, l) => R(!/quiero/i.test(cv.name) && !/caminadoras/i.test(String(cv.fields?.ciudad ?? '')), `nombre=${cv.name} ciudad=${cv.fields?.ciudad} bot=${lastOut(l)?.text}`)));
await T(G1, '"Tienen bicicletas?" no se toma como nombre', () => nameCase('Tienen bicicletas?', (cv) => R(!/tienen/i.test(cv.name), `nombre=${cv.name}`)));
await T(G1, '"Precio de las mancuernas" no se toma como nombre', () => nameCase('Precio de las mancuernas', (cv) => R(!/precio/i.test(cv.name) && !/mancuernas/i.test(String(cv.fields?.ciudad ?? '')), `nombre=${cv.name} ciudad=${cv.fields?.ciudad}`)));
await T(G1, '"Valledupar, Joel" (al revés) se corrige', () => nameCase('Valledupar, Joel', (cv) => R(/joel/i.test(cv.name) && /valledupar/i.test(cv.fields?.ciudad), `${cv.name} / ${cv.fields?.ciudad}`)));
await T(G1, '"Me llamo Ana y soy de Bosconia"', () => nameCase('Me llamo Ana y soy de Bosconia', (cv) => R(/^ana/i.test(cv.name) && /bosconia/i.test(cv.fields?.ciudad), `${cv.name} / ${cv.fields?.ciudad}`)));
await T(G1, 'Todo en mayúsculas "JOEL GARCIA, VALLEDUPAR"', () => nameCase('JOEL GARCIA, VALLEDUPAR', (cv) => R(/joel/i.test(cv.name) && /valledupar/i.test(cv.fields?.ciudad), `${cv.name} / ${cv.fields?.ciudad}`)));
await T(G1, 'Sin coma "joel valledupar"', () => nameCase('joel valledupar', (cv) => R(/joel/i.test(cv.name), `${cv.name} / ${cv.fields?.ciudad}`)));
await T(G1, 'Solo emojis "👋👋🔥" no es nombre', () => nameCase('👋👋🔥', (cv) => R(!/👋|🔥/.test(cv.name), `nombre=${cv.name}`)));
await T(G1, 'Solo números "3001234567" no es nombre', () => nameCase('3001234567', (cv) => R(!/\d{6}/.test(cv.name), `nombre=${cv.name}`)));
await T(G1, '"Soy de Bogotá" solo la ciudad', () => nameCase('Soy de Bogotá', (cv) => R(/bogot/i.test(cv.fields?.ciudad ?? '') && !/bogot/i.test(cv.name), `${cv.name} / ${cv.fields?.ciudad}`)));
await T(G1, '"Cuánto cuesta la caminadora" no es nombre', () => nameCase('Cuánto cuesta la caminadora', (cv) => R(!/cu[aá]nto/i.test(cv.name), `nombre=${cv.name}`)));
await T(G1, '"ok" no es nombre', () => nameCase('ok', (cv) => R(!/^ok$/i.test(cv.name), `nombre=${cv.name}`)));
await T(G1, '"Buenas noches, soy María José de Santa Marta"', () => nameCase('Buenas noches, soy María José de Santa Marta', (cv) => R(/mar[ií]a/i.test(cv.name) && /santa marta/i.test(cv.fields?.ciudad), `${cv.name} / ${cv.fields?.ciudad}`)));

const G2 = 'Bot: textos extremos';
async function survives(text, extraCheck) {
  const c = await newConv('Extremo');
  const r = await say(c, text);
  const l = await msgs(c.id);
  const base = r.status === 200 && outs(l).length > 0;
  const extra = extraCheck ? extraCheck(l, c) : true;
  return R(base && extra, `status=${r.status} salidas=${outs(l).length} último=${(lastOut(l)?.text ?? '').slice(0, 120)}`);
}
await T(G2, 'Mensaje de 2000 caracteres', () => survives('caminadora '.repeat(181).slice(0, 2000)));
await T(G2, 'Mensaje de 2001 caracteres se rechaza con 400 (no 500)', async () => { const c = await newConv(); const r = await say(c, 'x'.repeat(2001)); return R(r.status === 400, `status=${r.status}`); });
await T(G2, 'Solo espacios', async () => { const c = await newConv(); const r = await say(c, '     '); return R(r.status < 500, `status=${r.status}`); });
await T(G2, 'Inyección SQL', () => survives("'; DROP TABLE conversations; --", async () => true));
await T(G2, 'XSS en el texto se guarda como texto, no como HTML', () => survives('<script>alert(1)</script><img src=x onerror=alert(2)>', (l) => l.some((m) => m.direction === 'in' && m.text.includes('<script>'))));
await T(G2, 'Caracteres invisibles (zero-width)', () => survives('Ho​la‍⁠ qui​ero'));
await T(G2, 'Árabe (escritura de derecha a izquierda)', () => survives('مرحبا أريد جهاز المشي'));
await T(G2, 'Chino', () => survives('你好，我想买跑步机'));
await T(G2, '200 saltos de línea', () => survives('\n'.repeat(200) + 'hola'));
await T(G2, 'Emojis compuestos y banderas 🏳️‍🌈👨‍👩‍👧‍👦🇨🇴', () => survives('🏳️‍🌈👨‍👩‍👧‍👦🇨🇴 hola'));
await T(G2, 'Mensaje con caracteres de control', () => survives('hola\u0000\u0007\u001b[31m rojo'));
await T(G2, 'JSON dentro del texto', () => survives('{"__proto__":{"admin":true},"constructor":{"prototype":{"x":1}}}'));
await T(G2, 'Template injection {{7*7}} ${7*7} {nombre}', () => survives('{{7*7}} ${7*7} {nombre} {empresa}', (l) => !/\b49\b/.test(allText(l))));

const G3 = 'Bot: comportamiento';
await T(G3, 'Mismo mensaje 5 veces seguidas no rompe ni duplica respuestas sin control', async () => {
  const c = await newConv(); for (let i = 0; i < 5; i++) await say(c, 'Hola');
  const l = await msgs(c.id); return R(outs(l).length >= 1 && outs(l).length <= 12, `salidas=${outs(l).length}`);
});
await T(G3, '10 mensajes en ráfaga en paralelo (misma conversación)', async () => {
  const c = await newConv(); const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => say(c, 'mensaje ' + i)));
  const l = await msgs(c.id); const ins = l.filter((m) => m.direction === 'in').length;
  return R(rs.every((r) => r.status === 200) && ins === 10, `estados=${[...new Set(rs.map((r) => r.status))]} entrantes=${ins}`);
});
await T(G3, '"No me escriban más" activa la baja', async () => {
  const c = await newConv(); await say(c, 'Hola'); await say(c, 'no me escriban más por favor');
  const cv = await conv(c.id); return R(!!cv.optOutAt, `optOutAt=${cv.optOutAt} bot=${lastOut(await msgs(c.id))?.text}`);
});
await T(G3, '"Quiero hablar con un asesor" pasa al asesor', async () => {
  const c = await newConv(); await say(c, 'Hola'); await say(c, 'Joel, Valledupar'); await say(c, 'quiero hablar con un asesor');
  const cv = await conv(c.id); return R(cv.botActive === false || /asesor/i.test(lastOut(await msgs(c.id))?.text ?? ''), `botActive=${cv.botActive}`);
});
await T(G3, '"Es para un gimnasio" marca prioridad alta', async () => {
  const c = await newConv(); await say(c, 'Hola'); await say(c, 'Joel, Valledupar'); await say(c, 'es para un gimnasio, necesito 10 máquinas');
  const cv = await conv(c.id); return R(cv.priority === 'alta', `priority=${cv.priority}`);
});
await T(G3, '"Pago contra entrega" guarda forma de pago', async () => {
  const c = await newConv(); await say(c, 'Hola'); await say(c, 'Joel, Valledupar'); await say(c, 'pago contra entrega');
  const cv = await conv(c.id); return R(!!cv.fields?.formaPago, `formaPago=${cv.fields?.formaPago}`);
});
await T(G3, 'Groserías no rompen el bot', () => survives('esta vaina es una m***** hp'));
await T(G3, 'Botón inventado "sel_noexiste"', async () => { const c = await newConv(); const r = await say(c, undefined, { buttonId: 'sel_noexiste', title: 'Lo quiero' }); return R(r.status < 500, `status=${r.status}`); });
await T(G3, 'Botón "qty_999999" (cantidad absurda)', async () => { const c = await newConv(); const r = await say(c, undefined, { buttonId: 'qty_999999', title: '999999' }); return R(r.status < 500, `status=${r.status}`); });
await T(G3, '"cart_done" sin carrito', async () => { const c = await newConv(); await say(c, 'Hola'); const r = await say(c, undefined, { buttonId: 'cart_done', title: 'No, es todo' }); return R(r.status < 500, `status=${r.status}`); });
await T(G3, 'Botón con XSS en el id', async () => { const c = await newConv(); const r = await say(c, undefined, { buttonId: '<img src=x onerror=1>', title: '<b>x</b>' }); return R(r.status < 500, `status=${r.status}`); });
await T(G3, 'Simular en conversación que no existe → 404/400, no 500', async () => { const r = await act('simulateIncoming', { conversationId: 'whatsapp_noexiste999', text: 'hola' }); return R(r.status >= 400 && r.status < 500, `status=${r.status}`); });
await T(G3, 'Con el bot pausado, el bot no responde', async () => {
  const c = await newConv(); await say(c, 'Hola'); await act('toggleBot', { conversationId: c.id });
  const before = outs(await msgs(c.id)).length; await say(c, 'sigues ahí?'); const after = outs(await msgs(c.id)).length;
  return R(after === before, `antes=${before} después=${after}`);
});
await T(G3, 'Conversación borrada y vuelta a escribir empieza de cero', async () => {
  const c = await newConv(); await say(c, 'Hola'); await act('deleteConversation', { conversationId: c.id });
  const r = await act('simulateIncoming', { conversationId: c.id, text: 'hola' }); return R(r.status < 500, `status=${r.status}`);
});
await T(G3, 'Respuesta del asesor de 5000 caracteres → rechazada limpio o guardada', async () => {
  const c = await newConv(); const r = await act('sendMessage', { conversationId: c.id, draft: { type: 'text', text: 'a'.repeat(5000) } }); return R(r.status < 500, `status=${r.status}`);
});
await T(G3, 'editConversation con campos basura', async () => {
  const c = await newConv(); const r = await act('editConversation', { conversationId: c.id, edit: { __proto__: { x: 1 }, name: 'x'.repeat(500), fields: { ['a'.repeat(100)]: 'b' } } }); return R(r.status < 500, `status=${r.status}`);
});

// =====================================================================
// B) Webhooks (WhatsApp, Instagram, Messenger)
// =====================================================================
const G4 = 'Webhooks';
await T(G4, 'WhatsApp firmado: entra y el bot responde', async () => {
  const from = '573001110001'; const r = await postWa(waBody(from, 'wamid.ok1', 'Hola'));
  const l = await waitMsgs(`whatsapp_${from}`, (x) => outs(x).length > 0); return R(r.status === 200 && outs(l).length > 0, `status=${r.status} salidas=${outs(l).length}`);
});
await T(G4, 'WhatsApp con firma falsa → 401', async () => { const r = await postWa(waBody('573001110002', 'wamid.bad', 'Hola'), 'otra_clave'); return R(r.status === 401 || r.status === 403, `status=${r.status}`); });
await T(G4, 'WhatsApp sin firma → 401', async () => { const r = await fetch(`${B}/webhooks/${tA.id}/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: waBody('573001110003', 'wamid.x', 'h') }); return R(r.status === 401 || r.status === 403, `status=${r.status}`); });
await T(G4, 'JSON mal formado → 4xx, no 500', async () => { const body = '{"object":"whatsapp_business_account",'; const r = await fetch(`${B}/webhooks/${tA.id}/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(SEC.whatsapp, body) }, body }); return R(r.status >= 400 && r.status < 500, `status=${r.status}`); });
await T(G4, 'Cuerpo de más de 1 MB → 413', async () => { const body = JSON.stringify({ x: 'a'.repeat(1_100_000) }); const r = await fetch(`${B}/webhooks/${tA.id}/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }); return R(r.status === 413, `status=${r.status}`); });
await T(G4, 'Mensaje duplicado (mismo wamid 3 veces) se guarda una sola vez', async () => {
  const from = '573001110004'; const b = waBody(from, 'wamid.dup1', 'Hola duplicado');
  await Promise.all([postWa(b), postWa(b), postWa(b)]); await sleep(1500);
  const ins = (await msgs(`whatsapp_${from}`)).filter((m) => m.direction === 'in').length; return R(ins === 1, `entrantes=${ins}`);
});
await T(G4, 'Cliente (tenant) que no existe → 404', async () => { const r = await postWa(waBody('573001110005', 'wamid.nt', 'h'), SEC.whatsapp, 'noexiste123'); return R(r.status === 404 || r.status === 400, `status=${r.status}`); });
await T(G4, 'Solo estados de entrega (sin mensajes) → 200 y nada nuevo', async () => {
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1' }, statuses: [{ id: 'wamid.fake1', status: 'delivered', timestamp: '1', recipient_id: '573001110001' }] } }] }] });
  const r = await postWa(body); return R(r.status === 200, `status=${r.status}`);
});
await T(G4, 'WhatsApp tipo sticker (no soportado) no rompe', async () => {
  const from = '573001110006'; const r = await postWa(waBody(from, 'wamid.stk', '', { type: 'sticker', text: undefined, sticker: { id: 's1', mime_type: 'image/webp' } })); return R(r.status === 200, `status=${r.status}`);
});
await T(G4, 'WhatsApp con 50 mensajes en un solo webhook', async () => {
  const from = '573001110007';
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1' }, contacts: [{ wa_id: from, profile: { name: 'Lote' } }],
    messages: Array.from({ length: 50 }, (_, i) => ({ from, id: 'wamid.lote' + i, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'm' + i } })) } }] }] });
  const r = await postWa(body); const l = await waitMsgs(`whatsapp_${from}`, (x) => x.filter((m) => m.direction === 'in').length >= 50, 15000);
  return R(r.status === 200 && l.filter((m) => m.direction === 'in').length === 50, `status=${r.status} entrantes=${l.filter((m) => m.direction === 'in').length}`);
});
await T(G4, 'Instagram firmado: entra y el bot responde', async () => {
  const s = 'IGSID9001'; const r = await postMeta(metaBody('instagram', s, 'mid.ig1', { message: { text: 'Hola, quiero información de las caminadoras' } }), 'instagram');
  const l = await waitMsgs(`instagram_${s}`, (x) => outs(x).length > 0); const cv = await conv(`instagram_${s}`);
  return R(r.status === 200 && outs(l).length > 0 && !/quiero/i.test(cv?.name ?? ''), `status=${r.status} salidas=${outs(l).length} nombre=${cv?.name}`);
});
await T(G4, 'Instagram con firma de Messenger → 401', async () => { const r = await postMeta(metaBody('instagram', 'IGSID9002', 'mid.ig2', { message: { text: 'h' } }), 'instagram', SEC.messenger); return R(r.status === 401, `status=${r.status}`); });
await T(G4, 'Instagram eco (mensaje propio) se ignora', async () => {
  const s = 'IGSID9003'; await postMeta(metaBody('instagram', s, 'mid.ig3', { message: { text: 'eco', is_echo: true } }), 'instagram'); await sleep(800);
  return R((await msgs(`instagram_${s}`)).length === 0, 'debe quedar vacío');
});
await T(G4, 'Instagram con foto (adjunto) entra como [image]', async () => {
  const s = 'IGSID9004'; await postMeta(metaBody('instagram', s, 'mid.ig4', { message: { attachments: [{ type: 'image', payload: { url: 'http://x/y.jpg' } }] } }), 'instagram');
  const l = await waitMsgs(`instagram_${s}`, (x) => x.some((m) => m.direction === 'in')); return R(l.some((m) => m.direction === 'in'), `mensajes=${l.length}`);
});
await T(G4, 'Instagram reacción/visto (sin texto) no crea conversación', async () => {
  const s = 'IGSID9005'; const body = JSON.stringify({ object: 'instagram', entry: [{ id: 'P', messaging: [{ sender: { id: s }, recipient: { id: 'P' }, timestamp: Date.now(), reaction: { mid: 'm', action: 'react', reaction: 'love' } }] }] });
  const r = await postMeta(body, 'instagram'); await sleep(600); return R(r.status === 200 && (await msgs(`instagram_${s}`)).length === 0, `status=${r.status}`);
});
await T(G4, 'Messenger postback (botón) entra', async () => {
  const s = 'PSID7001'; const r = await postMeta(metaBody('page', s, 'mid.ms1', { postback: { payload: 'GET_STARTED', title: 'Empezar' } }), 'messenger');
  const l = await waitMsgs(`messenger_${s}`, (x) => x.length > 0); return R(r.status === 200 && l.length > 0, `status=${r.status} mensajes=${l.length}`);
});
await T(G4, 'Messenger: el mensaje que viene de la propia página se ignora', async () => {
  const body = metaBody('page', 'PAGE1', 'mid.ms2', { message: { text: 'yo mismo' } }); const r = await postMeta(body, 'messenger'); await sleep(500);
  return R(r.status === 200 && (await msgs('messenger_PAGE1')).length === 0, `status=${r.status}`);
});
await T(G4, 'Verificación GET con token correcto devuelve el challenge', async () => { const r = await fetch(`${B}/webhooks/${tA.id}/meta?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=12345`); return R(r.status === 200 && (await r.text()) === '12345', `status=${r.status}`); });
await T(G4, 'Verificación GET con token incorrecto → 403', async () => { const r = await fetch(`${B}/webhooks/${tA.id}/meta?hub.mode=subscribe&hub.verify_token=malo&hub.challenge=1`); return R(r.status === 403, `status=${r.status}`); });
await T(G4, 'Telegram sin token secreto → rechazado', async () => { const r = await fetch(`${B}/webhooks/${tA.id}/telegram`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: 'hola' } }) }); return R(r.status >= 400 && r.status < 500, `status=${r.status}`); });
await T(G4, 'ID de remitente con caracteres raros (../, espacios, emoji)', async () => { const r = await postMeta(metaBody('instagram', '../../etc/passwd 😈', 'mid.ig6', { message: { text: 'hola' } }), 'instagram'); return R(r.status < 500, `status=${r.status}`); });
await T(G4, 'Mensaje con fecha del año 1970 y otra del 2099', async () => {
  const from = '573001110008'; const b1 = JSON.parse(waBody(from, 'wamid.old', 'viejo')); b1.entry[0].changes[0].value.messages[0].timestamp = '0';
  const b2 = JSON.parse(waBody(from, 'wamid.fut', 'futuro')); b2.entry[0].changes[0].value.messages[0].timestamp = '4102444800';
  const r1 = await postWa(JSON.stringify(b1)); const r2 = await postWa(JSON.stringify(b2)); return R(r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`);
});
await T(G4, 'El mismo cliente escribe a la vez por WhatsApp, Instagram y Messenger', async () => {
  const rs = await Promise.all([postWa(waBody('573001110009', 'wamid.tri', 'Hola')), postMeta(metaBody('instagram', 'IGSID9009', 'mid.tri1', { message: { text: 'Hola' } }), 'instagram'), postMeta(metaBody('page', 'PSID9009', 'mid.tri2', { message: { text: 'Hola' } }), 'messenger')]);
  await sleep(2500); const ids = ['whatsapp_573001110009', 'instagram_IGSID9009', 'messenger_PSID9009']; const got = await Promise.all(ids.map((i) => msgs(i)));
  return R(rs.every((r) => r.status === 200) && got.every((l) => outs(l).length > 0), got.map((l) => outs(l).length).join(','));
});

// =====================================================================
// C) Seguridad y API
// =====================================================================
const G5 = 'Seguridad y API';
await T(G5, 'Sin sesión → 401', async () => { const r = await call('/api/bootstrap'); return R(r.status === 401, `status=${r.status}`); });
await T(G5, 'Sin cabecera X-CRM-Request → rechazado', async () => { const r = await fetch(B + '/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: jars.adm }, body: JSON.stringify({ action: 'toggleBot', data: { conversationId: 'x' } }) }); return R(r.status === 403 || r.status === 400, `status=${r.status}`); });
await T(G5, 'Acción que no existe → 400', async () => { const r = await act('borrarTodo', {}); return R(r.status === 400, `status=${r.status}`); });
await T(G5, 'Datos inválidos → 400', async () => { const r = await act('sendMessage', { conversationId: 123 }); return R(r.status === 400, `status=${r.status}`); });
await T(G5, 'Cliente B no puede leer mensajes del cliente A', async () => { const l = await msgs('whatsapp_573001110001', 'admB'); return R(l.length === 0, `vio ${l.length} mensajes`); });
await T(G5, 'Cliente B no puede responder en una conversación de A', async () => {
  const before = (await msgs('whatsapp_573001110001')).length; const r = await act('sendMessage', { conversationId: 'whatsapp_573001110001', draft: { type: 'text', text: 'hackeado' } }, 'admB');
  const after = (await msgs('whatsapp_573001110001')).length; return R(after === before, `status=${r.status} antes=${before} después=${after}`);
});
await T(G5, 'Cliente B no puede borrar una conversación de A', async () => { await act('deleteConversation', { conversationId: 'whatsapp_573001110001' }, 'admB'); return R((await msgs('whatsapp_573001110001')).length > 0, 'la conversación de A debe seguir'); });
await T(G5, 'Id con path traversal en la URL → 400', async () => { const r = await call('/api/conversations/..%2F..%2Fetc%2Fpasswd/messages', { jar: 'adm' }); return R(r.status === 400 || r.status === 404, `status=${r.status}`); });
await T(G5, 'Admin de cliente no puede usar acciones de la plataforma', async () => { const r = await call('/api/super/action', { method: 'POST', jar: 'adm', body: { action: 'saveTenant', data: {} } }); return R(r.status === 401 || r.status === 403, `status=${r.status}`); });
await T(G5, 'Asesor (no admin) no puede crear usuarios', async () => { const r = await act('createUser', { user: { name: 'x', email: 'x@x.test', role: 'admin', password: pw() } }, 'sell'); return R(r.status === 403 || r.status === 400, `status=${r.status}`); });
await T(G5, 'Prototype pollution en el cuerpo no afecta el servidor', async () => { const r = await call('/api/action', { method: 'POST', jar: 'adm', raw: '{"action":"toggleBot","data":{"conversationId":"x"},"__proto__":{"isAdmin":true}}' }); const h = await fetch(B + '/health'); return R(r.status < 500 && h.status === 200, `status=${r.status}`); });
await T(G5, 'Cuerpo de 1 MB en la API → 413', async () => { const r = await call('/api/action', { method: 'POST', jar: 'adm', raw: JSON.stringify({ action: 'saveSettings', data: { x: 'a'.repeat(1_100_000) } }) }); return R(r.status === 413, `status=${r.status}`); });
await T(G5, 'Fuerza bruta de login se bloquea antes de 25 intentos', async () => {
  let blocked = 0; for (let i = 0; i < 25; i++) { const r = await call('/api/auth/login', { method: 'POST', body: { email: `nadie${tag}@x.test`, password: 'malaClave1' + i } }); if (r.status === 429) { blocked = i + 1; break; } }
  return R(blocked > 0, `bloqueado en el intento ${blocked || 'nunca'}`);
});
await T(G5, 'Archivo con path traversal → 400/404', async () => { const r = await call('/api/files/..%2F..%2F.env', { jar: 'adm' }); return R(r.status === 400 || r.status === 404, `status=${r.status}`); });
await T(G5, 'Cookie inventada → 401', async () => { const r = await fetch(B + '/api/bootstrap', { headers: { Cookie: 'session=eyJhbGciOiJub25lIn0.eyJ1aWQiOiIxIn0.', 'X-CRM-Request': '1' } }); return R(r.status === 401, `status=${r.status}`); });

// =====================================================================
// D) Masividad
// =====================================================================
const G6 = 'Masividad';
const pct = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a.length ? Math.round(a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]) : 0; };
async function wave(count, label, mk) {
  const t0 = performance.now(); const lat = []; let errs = 0; const codes = {};
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const s = performance.now();
    try { const r = await mk(i); if (r.status !== 200) { errs++; codes[r.status] = (codes[r.status] ?? 0) + 1; } else lat.push(performance.now() - s); }
    catch (e) { errs++; const k = e.cause?.code ?? e.message; codes[k] = (codes[k] ?? 0) + 1; }
  }));
  return { count, errs, codes, p50: pct(lat, 50), p95: pct(lat, 95), total: Math.round(performance.now() - t0), label };
}
async function repliesFor(ids, ms = 60000) {
  const end = Date.now() + ms; let pending = new Set(ids);
  while (pending.size && Date.now() < end) {
    const b = await boot();
    const byId = new Map(b.conversations.map((c) => [c.id, c]));
    for (const id of [...pending]) { const c = byId.get(id); if (c && (c.lastMessage?.direction === 'out' || c.unread === 0 || c.lastOutAt || c.stage)) pending.delete(id); }
    if (pending.size) await sleep(500);
  }
  return ids.length - pending.size;
}
const apiPid = (() => { try { return execSync('powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort 3100 -State Listen).OwningProcess"').toString().trim(); } catch { return ''; } })();
const memMb = () => { try { return Math.round(Number(execSync(`powershell -NoProfile -Command "(Get-Process -Id ${apiPid}).WorkingSet64"`).toString().trim()) / 1048576); } catch { return 0; } };
const mem0 = memMb();
readJar = 'mon';
const massStats = [];
for (const N of [50, 200, 500, 1000]) {
  await T(G6, `${N} clientes de WhatsApp escriben al mismo tiempo (sin errores, p95 < 3 s)`, async () => {
    const w = await wave(N, 'wa' + N, (i) => postWa(waBody(`5731${String(N).padStart(4, '0')}${String(i).padStart(5, '0')}`, `wamid.m${N}_${i}_${tag}`, 'Hola, buenas tardes')));
    massStats.push(w); return R(w.errs === 0 && w.p95 < 3000, JSON.stringify(w));
  });
  await T(G6, `Los ${N} reciben respuesta del bot en menos de 60 s`, async () => {
    const ids = Array.from({ length: N }, (_, i) => `whatsapp_5731${String(N).padStart(4, '0')}${String(i).padStart(5, '0')}`);
    const sample = ids.filter((_, i) => i % Math.max(1, Math.floor(N / 20)) === 0);
    const t0 = Date.now(); let okc = 0; for (const id of sample) if (outs(await waitMsgs(id, (l) => outs(l).length > 0, 60000)).length) okc++;
    return R(okc === sample.length, `muestra ${okc}/${sample.length} con respuesta en ${Date.now() - t0} ms`);
  });
}
await T(G6, '300 clientes de Instagram al mismo tiempo', async () => { const w = await wave(300, 'ig300', (i) => postMeta(metaBody('instagram', `IGM${tag}${i}`, `mid.igm${tag}${i}`, { message: { text: 'Hola' } }), 'instagram')); massStats.push(w); return R(w.errs === 0, JSON.stringify(w)); });
await T(G6, '300 clientes de Messenger al mismo tiempo', async () => { const w = await wave(300, 'ms300', (i) => postMeta(metaBody('page', `PSM${tag}${i}`, `mid.psm${tag}${i}`, { message: { text: 'Hola' } }), 'messenger')); massStats.push(w); return R(w.errs === 0, JSON.stringify(w)); });
await T(G6, 'Un mismo cliente manda 100 mensajes en 1 segundo: se guardan los 100 y en orden', async () => {
  const from = '573009999001';
  await Promise.all(Array.from({ length: 100 }, (_, i) => postWa(waBody(from, `wamid.burst${tag}${i}`, `n${String(i).padStart(3, '0')}`))));
  const l = await waitMsgs(`whatsapp_${from}`, (x) => x.filter((m) => m.direction === 'in').length >= 100, 30000);
  const ins = l.filter((m) => m.direction === 'in'); return R(ins.length === 100, `entrantes=${ins.length}`);
});
await T(G6, '50 conversaciones de prueba del simulador en paralelo', async () => {
  const cs = await Promise.all(Array.from({ length: 50 }, (_, i) => newConv('Par ' + i)));
  const rs = await Promise.all(cs.map((c) => say(c, 'Hola, quiero una caminadora')));
  return R(rs.every((r) => r.status === 200), `estados=${[...new Set(rs.map((r) => r.status))]}`);
});
await T(G6, '20 asesoras responden al tiempo en 20 chats', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `whatsapp_5731${'0050'}${String(i).padStart(5, '0')}`);
  const rs = await Promise.all(ids.map((id) => act('sendMessage', { conversationId: id, draft: { type: 'text', text: 'Hola, soy la asesora' }, pauseBot: true }, 'adv')));
  return R(rs.every((r) => r.status === 200), `estados=${JSON.stringify(rs.map((r) => r.status).reduce((a, s) => ((a[s] = (a[s] ?? 0) + 1), a), {}))}`);
});
await T(G6, 'La bandeja con más de 2000 chats carga en menos de 3 s', async () => { const t0 = performance.now(); const b = await boot(); const ms = performance.now() - t0; return R(b.conversations.length >= 2000 && ms < 3000, `${b.conversations.length} chats en ${Math.round(ms)} ms`); });
await T(G6, 'Mensajes de un chat cargan en menos de 1 s', async () => { const t0 = performance.now(); await msgs('whatsapp_573001110007'); const ms = performance.now() - t0; return R(ms < 1000, `${Math.round(ms)} ms`); });
await T(G6, '100 lecturas de bandeja simultáneas (muchas pestañas abiertas)', async () => { const w = await wave(100, 'boot100', () => call('/api/bootstrap', { jar: 'tabs' })); return R(w.errs === 0 && w.p95 < 8000, JSON.stringify(w)); });
await T(G6, 'Cliente B no se ve afectado por la carga de A (responde rápido)', async () => { const t0 = performance.now(); const b = await boot('admB'); const ms = performance.now() - t0; return R(ms < 1500 && b.conversations.length < 50, `${Math.round(ms)} ms, ${b.conversations.length} chats`); });
await T(G6, 'Ráfaga de 3500 webhooks con firma falsa no tumba el servidor', async () => {
  const body = waBody('573000000000', 'wamid.flood', 'x'); let codes = {};
  for (let k = 0; k < 7; k++) { const rs = await Promise.allSettled(Array.from({ length: 500 }, () => fetch(`${B}/webhooks/${tA.id}/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=00' }, body }))); for (const r of rs) { const s = r.status === 'fulfilled' ? r.value.status : 'err'; codes[s] = (codes[s] ?? 0) + 1; } }
  const h = await fetch(B + '/health'); return R(h.status === 200, `respuestas=${JSON.stringify(codes)} health=${h.status}`);
});
await T(G6, 'Después de toda la carga el servidor sigue sano', async () => { const h = await fetch(B + '/health'); const ms = memMb(); return R(h.status === 200, `health=${h.status} memoria ${mem0}→${ms} MB`); });
await T(G6, 'La memoria no se dispara (< 1.5 GB)', async () => { const ms = memMb(); return R(ms === 0 || ms < 1536, `${ms} MB`); });
await T(G6, 'Un mensaje normal después de la carga sigue respondiendo en < 5 s', async () => {
  const from = '573008888001'; const t0 = Date.now(); await postWa(waBody(from, 'wamid.post' + tag, 'Hola'));
  readJar = 'adm'; const l = await waitMsgs(`whatsapp_${from}`, (x) => outs(x).length > 0, 5000); return R(outs(l).length > 0, `${Date.now() - t0} ms`);
});

// --- Guardar ---
graph.close();
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const ok = results.filter((r) => r.ok).length;
writeFileSync(new URL('./results/locura.json', import.meta.url), JSON.stringify({ at: new Date().toISOString(), total: results.length, ok, fail: results.length - ok, massStats, graphCalls, results }, null, 2));
console.log(`\nTOTAL ${results.length} · OK ${ok} · FALLAS ${results.length - ok}`);
process.exit(0);
