/* Si ya sabemos la ciudad, no se vuelve a preguntar. npx tsx shared/city-kept.check.ts */
import assert from 'node:assert/strict';
import { DEFAULT_FLOW } from './flow';
import { processIncoming } from './flow-engine';
import { newConversation } from './messages';
import { Conversation } from './models';
import { SEED_PRODUCTS, SEED_SETTINGS } from './seed';

const NOW = Date.UTC(2026, 11, 3, 4);
let conv = newConversation('messenger', '30034012616284732', 'Joel', NOW);
const say = (text: string) => {
  const r = processIncoming({ conv, flow: DEFAULT_FLOW, products: SEED_PRODUCTS, settings: SEED_SETTINGS, now: NOW }, { text });
  conv = { ...conv, ...r.patch } as Conversation;
  return r.replies.map((m) => m.text ?? '').join(' | ');
};

// Caso real del 2-dic: da la ciudad sin el nombre, y después el bot le pide el nombre.
say('Hola');
say('De Valledupar');
assert.equal(conv.fields.ciudad, 'Valledupar');
conv = { ...conv, name: '', bot: { ...conv.bot, nameGiven: false, nodeId: DEFAULT_FLOW.startNode } } as Conversation;
const t = say('Joel');
assert.equal(conv.fields.ciudad, 'Valledupar', 'la ciudad se borró al dar solo el nombre');
assert.ok(!/qué ciudad/i.test(t), `volvió a preguntar la ciudad: ${t}`);
console.log('✔ Ciudad conservada: OK');
