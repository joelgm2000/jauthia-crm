/**
 * Motor del bot SDR. Es puro (sin I/O): recibe la conversación + el mensaje entrante y devuelve
 * las respuestas, el parche de la conversación, las notas y las tareas.
 * Lo usan el backend Node/Express (backend/src/core.ts) y el modo demo del navegador.
 */
import { canBeHot, DEFAULT_FLOW, FlowConfig, FlowNode, FlowOption, STAGE_ORDER, stageDef } from './flow';
import {
  CITA_BTN, CITA_DAY_NODE, CITA_TIME_NODE, CitaKind, cannotCome, citaLabel, citasOf, dateKeyOf, dayButtonId, dayLong,
  isValidSlot, localToUtc, openDays, parseDay, parseTime, parseTimeButton, slotsFor, timeButtonId, timeLabel,
} from './citas';
import { isOpen, nextOpening } from './hours';
import { Conversation, CrmSettings, CrmTask, IntentAlert, IntentType, Product, ProductVariant, StageId } from './models';
import { DEFAULT_OPT_IN, isOptOut, OPT_IN_BTN, OPT_IN_REPLY, OPT_IN_TAG, OPT_OUT_REPLY, OPT_OUT_TAG } from './optout';
import { isGreeting, parseCorrection, parseNameCity } from './parse';
import {
  AVAIL_LABEL, BTN, cartText, cartValue, detectProducts, hasVariants, matchVariant, OutgoingDraft, parseVariantButton, productCard, productDetails, recommend, variantButtonId,
} from './products';
import { applyTone, missingRequired, NO_CITY, personaOf, RequiredDatum, requiredOf } from './seller';
import { hash, includesWord, normalize, titleCase } from './text';
import { MINUTE } from './time';

export type { OutgoingDraft } from './products';
export type TaskDraft = Omit<CrmTask, 'id' | 'createdAt'>;

/** Paso del flujo en el que el bot pregunta si le interesa otro producto antes de pasar al asesor. */
export const CART_NODE = 'carrito';
/** Paso en el que el bot pregunta la opción (peso, talla…) de un producto. */
export const VARIANT_NODE = 'opcion';

export interface EngineInput {
  text?: string;
  buttonId?: string;
  isMedia?: boolean;
  /** image, document, audio, video, sticker. */
  mediaKind?: string;
}

export interface EngineContext {
  conv: Conversation;
  flow: FlowConfig;
  products: Product[];
  settings: CrmSettings;
  now: number;
}

export interface EngineResult {
  replies: OutgoingDraft[];
  patch: Partial<Conversation>;
  tasks: TaskDraft[];
  /** Notas internas visibles solo para el equipo (cambios de etapa, alertas). */
  notes: string[];
}

// ---------------------------------------------------------------------------
// Nota resumen para el asesor
// ---------------------------------------------------------------------------

export function buildSummary(conv: Conversation, products: Product[]): string {
  const f = conv.fields;
  // Con varios productos en el pedido, la categoría y la disponibilidad de uno solo confunden.
  const multi = (conv.cart?.length ?? 0) > 1;
  const model = f.modeloInteres || products.find((p) => conv.bot.lastProductIds.includes(p.id))?.name;
  const parts = [
    `Cliente: ${conv.name}`,
    f.ciudad,
    f.uso === 'hogar' ? 'Hogar' : f.uso === 'negocio' ? 'Gimnasio/negocio' : '',
    multi ? '' : f.subcategoria ? titleCase(f.subcategoria) : f.categoria ? titleCase(f.categoria) : '',
    f.pesoUsuario ? `${f.pesoUsuario} kg` : '',
    f.modoUso ? `Para ${f.modoUso}` : '',
    f.alturaTecho ? `Techo ${f.alturaTecho} cm` : '',
    f.piso ? titleCase(f.piso) : '',
    f.usuarios ? `${f.usuarios} usuarios` : '',
    f.rangoKg ? `Rango ${f.rangoKg}` : '',
    f.tipoPropiedad ? `Para ${f.tipoPropiedad}` : '',
    f.gastoLuz ? `Paga de luz: ${f.gastoLuz}` : '',
    f.recibo ? `Recibo: ${f.recibo}` : '',
    f.propietario ? `Propietario: ${f.propietario}` : '',
    f.objetivo ? `Busca: ${f.objetivo}` : '',
    f.horaLlamada ? `Llamar: ${f.horaLlamada}` : '',
    ...(conv.cart?.length
      ? [`Pedido: ${cartText(conv.cart)}`]
      : [f.cantidad ? `Cantidad: ${f.cantidad}` : '', model ? `Modelo: ${model}` : '']),
    f.formaPago ? `Quiere pagar con ${f.formaPago}` : '',
    f.disponibilidad && !multi ? AVAIL_LABEL[f.disponibilidad] : '',
  ].filter(Boolean);
  return parts.join('. ') + '.';
}

// ---------------------------------------------------------------------------
// Motor principal
// ---------------------------------------------------------------------------

const PAYMENT_WORDS: [string, string][] = [
  ['efectivo', 'efectivo'],
  ['transferencia', 'transferencia'],
  ['llave', 'transferencia (llave)'],
  ['nequi', 'transferencia (Nequi)'],
  ['daviplata', 'transferencia (Daviplata)'],
  ['tarjeta', 'tarjeta'],
  ['addi', 'Addi'],
  ['plan separe', 'plan separe'],
  ['cuotas', 'plan separe'],
  ['contra entrega', 'contra entrega'],
  ['contraentrega', 'contra entrega'],
  ['pago al recibir', 'contra entrega'],
];

/** Cómo queda registrada en el campo la respuesta que fue un archivo (p. ej. el recibo de luz). */
const MEDIA_LABEL: Record<string, string> = {
  image: '📷 Envió una foto', document: '📎 Envió un documento', audio: '🎤 Envió un audio', video: '🎥 Envió un video', sticker: '📷 Envió una imagen',
};

export function processIncoming(ctx: EngineContext, input: EngineInput): EngineResult {
  const flow = ctx.flow ?? DEFAULT_FLOW;
  const run = new Run(ctx, flow);
  run.handle(input);
  return run.result();
}

/**
 * El cliente eligió productos pero no contestó "¿te interesa otro producto?": pasado el tiempo de espera,
 * pasa al asesor con lo que lleva (a quien ya eligió nunca se le deja esperando). null = todavía no.
 */
export function cartTimeout(ctx: EngineContext): EngineResult | null {
  const c = ctx.conv;
  const flow = ctx.flow ?? DEFAULT_FLOW;
  const wait = (flow.cartWaitMinutes ?? 15) * MINUTE;
  if (!c.botActive || c.bot.nodeId !== CART_NODE || !c.bot.awaitingSince || ctx.now - c.bot.awaitingSince < wait) return null;
  const run = new Run(ctx, flow);
  run.closeCart();
  return run.result();
}

class Run {
  private conv: Conversation;
  private replies: OutgoingDraft[] = [];
  private tasks: TaskDraft[] = [];
  private notes: string[] = [];
  private scoreDelta = 0;
  /** Puntaje mínimo garantizado (p. ej. al tocar "Lo quiero" ya está a punto de comprar). */
  private scoreFloor = 0;
  /** En este turno ya se dijo el saludo completo del nodo inicial. */
  private greeted = false;

  /** No ofrecer la cita en el traspaso (ya se está hablando de citas). */
  private noCitaOffer = false;

  constructor(private ctx: EngineContext, private flow: FlowConfig) {
    // Copia profunda para no mutar el estado del llamador.
    this.conv = JSON.parse(JSON.stringify(ctx.conv)) as Conversation;
  }

  result(): EngineResult {
    const c = this.conv;
    const stageProb = stageDef(c.stage)?.probability ?? 0;
    c.score = Math.min(100, Math.max(stageProb, c.score + this.scoreDelta, this.scoreFloor));
    const wasHot = this.ctx.conv.hot;
    // En los primeros mensajes nunca es "caliente": todavía no hay suficiente información.
    const enoughTalk = (c.bot.inboundCount ?? 0) >= (this.ctx.settings.minMessagesForHot ?? 3);
    c.hot = enoughTalk && canBeHot(c.stage) && c.score >= (this.ctx.settings.hotThreshold || 70);
    if (c.hot && !wasHot) this.notes.push(`🔥 ${c.name} está a punto de comprar (puntaje ${c.score}).`);
    // Primer contacto que ya pide algo concreto ("¿cuánto vale la trotadora?"): el saludo va primero,
    // dentro de la primera burbuja, y nunca después de los productos.
    if ((c.bot.inboundCount ?? 0) === 1 && !this.greeted && this.replies.length) {
      const hello = this.fill(this.flow.messages.greeting || '¡Hola! 👋 Gracias por escribir a {empresa}.');
      const first = this.replies[0];
      if (first.type !== 'carousel' && first.text) first.text = `${hello}\n${first.text}`;
      else this.replies.unshift({ type: 'text', text: hello });
    }
    const tone = personaOf(this.flow).tone;
    for (const r of this.replies) {
      r.text = applyTone(r.text, tone);
      if (r.header) r.header = applyTone(r.header, tone);
    }
    const patch: Partial<Conversation> = {
      stage: c.stage,
      stageChangedAt: c.stageChangedAt,
      botActive: c.botActive,
      bot: c.bot,
      fields: c.fields,
      tags: c.tags,
      priority: c.priority,
      score: c.score,
      hot: c.hot,
      intent: c.intent ?? null,
      summary: c.summary,
      assignedTo: c.assignedTo ?? null,
      name: c.name,
      value: c.value,
      ...(c.cart ? { cart: c.cart } : {}),
      ...(c.cita !== undefined ? { cita: c.cita } : {}),
      ...(c.optOutAt !== undefined ? { optOutAt: c.optOutAt } : {}),
      ...(c.optInAt !== undefined ? { optInAt: c.optInAt } : {}),
    };
    return { replies: this.replies, patch, tasks: this.tasks, notes: this.notes };
  }

  handle(input: EngineInput): void {
    const c = this.conv;
    const text = input.text ?? '';
    const norm = normalize(text);

    c.bot.inboundCount = (c.bot.inboundCount ?? 0) + 1;
    // Un asesor le devolvió la conversación: solo cuenta para este primer mensaje.
    const resumed = !!c.bot.resumed;
    c.bot.resumed = undefined;
    const hadSeenProducts = c.bot.shownProductIds.length > 0 || c.bot.lastProductIds.length > 0;
    // Respondió: se reinicia el seguimiento.
    c.bot.awaitingSince = undefined;
    c.bot.followUpStep = 0;
    if (c.stage === 'nuevo') this.moveStage('calificando');

    this.detectSignals(norm, input);

    // "No me escriban más": se respeta de inmediato (política de Meta), con el bot activo o en pausa.
    if (!c.optOutAt && !input.buttonId && isOptOut(text)) {
      c.optOutAt = this.ctx.now;
      c.optInAt = null;
      c.tags = c.tags.filter((t) => t !== OPT_IN_TAG);
      if (!c.tags.includes(OPT_OUT_TAG)) c.tags.push(OPT_OUT_TAG);
      this.replies.push({ type: 'text', text: OPT_OUT_REPLY });
      this.notes.push('🚫 El cliente pidió no recibir más mensajes: se apagaron el remarketing, las alertas de compra y las plantillas para él. Si vuelve a escribir, sí se le puede responder.');
      return;
    }

    // Con el bot apagado solo se analizan señales (alertas y puntaje).
    if (!c.botActive) {
      // La ficha técnica es informativa: se responde aunque el bot esté en pausa.
      if (input.buttonId?.startsWith(BTN.details)) {
        const p = this.ctx.products.find((x) => x.id === input.buttonId!.slice(BTN.details.length));
        if (p) {
          this.replies.push(...productDetails(p, this.ctx.settings.companyName));
          this.setIntent('producto', `Vio la ficha de ${p.name}`, [p.id]);
          this.scoreDelta += 10;
        }
      }
      // Botones de citas (se ofrecen al pasar al asesor): funcionan aunque el bot esté en pausa.
      if (input.buttonId && !this.handleOptInButton(input.buttonId)) this.handleCitaButton(input.buttonId);
      return;
    }

    if (!input.buttonId) this.prefill(norm);

    // 1) Botones de las tarjetas de producto y de las citas (válidos en cualquier punto del flujo).
    if (input.buttonId && (this.handleOptInButton(input.buttonId) || this.handleProductButton(input.buttonId) || this.handleCitaButton(input.buttonId))) return;

    // 2) Pregunta frecuente ("¿hacen envíos?"): responde y retoma el control de la conversación.
    const faq = input.buttonId ? undefined : (this.flow.faqs ?? []).find((f) => f.keywords.some((k) => includesWord(norm, k)));
    const faqKw = faq ? normalize(faq.keywords.find((k) => includesWord(norm, k)) ?? '') : '';
    // Un disparador cuya palabra es parte de la pregunta frecuente ("¿tiene garantía?") no cuenta.
    let trig = this.flow.triggers.find((t) => t.keywords.some((k) => includesWord(norm, k) && !(faqKw && faqKw.includes(normalize(k)))));
    if (faq) {
      this.say(this.warrantyAnswer(faq.keywords, text) ?? faq.answer);
      this.scoreDelta += 2;
      const mentionedFaq = detectProducts(text, this.ctx.products);
      // "¿Cuánto vale el envío?" es una duda de la FAQ, no una solicitud de cotización.
      if (trig?.intent === 'precio' && !mentionedFaq.length) trig = undefined;
      if (!trig) {
        if (mentionedFaq.length) this.showMentioned(mentionedFaq);
        this.resume();
        return;
      }
    }

    // Citas: respondiendo qué día / a qué hora, o pide una cita ("¿puedo pasar por la tienda?").
    const service = trig && (trig.intent === 'soporte' || trig.intent === 'pago' || trig.intent === 'humano');
    if (!service && (c.bot.nodeId === CITA_DAY_NODE || c.bot.nodeId === CITA_TIME_NODE)) return this.handleCitaText(text);
    const citas = citasOf(this.flow);
    if (citas.enabled && !service && !faq && !input.buttonId) {
      if (citas.keywords.some((k) => includesWord(norm, k))) return this.startCita('tienda');
      if (cannotCome(text) && c.bot.nodeId !== CART_NODE && c.bot.nodeId !== VARIANT_NODE) return this.offerAlternatives();
    }

    // 3) Esperando "¿te interesa otro producto?" o la opción. Soporte, pagos o "hablar con alguien" siguen su camino.
    if (!trig || trig.intent === 'compra' || trig.intent === 'precio') {
      if (c.bot.nodeId === CART_NODE) return this.handleCart(input, text, norm);
      if (c.bot.nodeId === VARIANT_NODE) return this.handleVariant(text, norm);
    }

    // 4) Disparadores que pasan al asesor sin esperar.
    if (trig) {
      const mentionedNow = detectProducts(text, this.ctx.products);
      // "Quiero comprar un producto" sin decir cuál: primero le preguntamos qué busca y le mostramos el listado.
      // Todavía no suma puntos de compra ni cambia de etapa: no sabemos qué quiere.
      if ((trig.intent === 'compra' || trig.intent === 'precio') && !mentionedNow.length && !c.fields.categoria && !c.bot.lastProductIds.length && !c.cart?.length) {
        const catNode = this.flow.nodes.find((n) => n.field === 'categoria' && n.kind === 'question');
        if (catNode) {
          this.scoreDelta += 5;
          this.setIntent('producto', 'Quiere comprar; aún no dice qué producto');
          this.ask(catNode, undefined, this.flow.messages.askProduct || '¡Con gusto te ayudo! 😊 ¿Qué producto te gustaría?');
          return;
        }
      }
      // "Quiero comprar una caminadora" / "¿Cuánto vale la trotadora?" sin haber visto opciones todavía:
      // le mostramos los productos y seguimos el flujo. Pasa al asesor cuando elija ("Lo quiero")
      // o cuando vuelva a pedir comprar/precio después de verlos.
      if ((trig.intent === 'compra' || trig.intent === 'precio') && !hadSeenProducts && mentionedNow.length) {
        this.scoreDelta += 5;
        this.showMentioned(mentionedNow);
        const intro = trig.intent === 'precio'
          ? this.flow.messages.choosePriced || 'Los precios cambian cada mes, así que una asesora te envía la cotización con tu descuento. 😊 Antes te ayudo a elegir la ideal.'
          : this.flow.messages.chooseToBuy || '¡Excelente! 😊 Te ayudo a elegir la ideal en un par de preguntas.';
        const early = this.missing('inicio');
        const pending = this.walk(this.flow.startNode);
        // El bot no suelta la conversación: explica el siguiente paso y hace UNA sola pregunta.
        if (early && early.key !== 'producto') this.askRequired(early, intro);
        else if (pending.kind === 'question') this.ask(pending, intro);
        else {
          this.say('Toca *Lo quiero* en la que te guste o *Ver detalles* para ver la ficha. 😊');
          c.bot.nodeId = 'recomendar';
          c.bot.awaitingSince = this.ctx.now;
        }
        return;
      }
      // "Quiero comprar las mancuernas de 10 kg": con opciones, va al pedido con la que dijo (o se le pregunta).
      if (trig.intent === 'compra' && mentionedNow.length === 1 && hasVariants(mentionedNow[0])) {
        this.scoreDelta += trig.score;
        if (trig.moveTo) this.moveStage(trig.moveTo);
        return this.chooseProduct(mentionedNow[0], text);
      }
      this.scoreDelta += trig.score;
      this.setIntent(trig.intent, trig.label);
      if (trig.moveTo) this.moveStage(trig.moveTo);
      if (trig.handoff) {
        // "¿Cuánto vale la caminadora?": guardamos qué busca para mostrarle opciones mientras tanto.
        const mentioned = mentionedNow;
        if (mentioned.length === 1) {
          c.fields.modeloInteres = mentioned[0].name;
          c.fields.disponibilidad = mentioned[0].availability;
          c.bot.lastProductIds = [mentioned[0].id];
          if (!c.value) c.value = mentioned[0].price;
        }
        if (mentioned.length) {
          if (!c.fields.categoria) c.fields.categoria = mentioned[0].category;
          if (!c.fields.subcategoria && mentioned.every((p) => p.subcategory === mentioned[0].subcategory)) c.fields.subcategoria = mentioned[0].subcategory;
          if (!c.tags.includes(mentioned[0].category)) c.tags.push(mentioned[0].category);
          this.setIntent(trig.intent, trig.label, mentioned.slice(0, this.flow.maxOptions).map((p) => p.id));
        }
        if (trig.intent === 'precio') this.say(this.flow.messages.noPrices);
        // Compra o cotización = venta: antes de pasar al asesor deben estar los datos obligatorios.
        this.handoff(trig.label, trig.intent, trig.intent === 'compra' || trig.intent === 'precio');
        return;
      }
    }

    // 5) Primer mensaje: saludo (y si ya pregunta por un producto, se lo mostramos).
    if (!c.bot.nodeId) {
      const mentioned = detectProducts(text, this.ctx.products);
      const start = this.node(this.flow.startNode);
      if (mentioned.length) this.showMentioned(mentioned);
      if (start) this.ask(start);
      return;
    }

    const node = this.node(c.bot.nodeId);
    if (!node) {
      this.ask(this.node(this.flow.startNode)!);
      return;
    }

    // "Me llamo Joel" / "soy de Bosconia": el cliente corrige su nombre o su ciudad en cualquier momento.
    if (node.parse !== 'name_city' && node.parse !== 'city' && this.correctData(text, node)) return;

    // 6) Esperando elección de las fichas.
    if (node.kind === 'recommend') {
      const mentioned = detectProducts(text, this.ctx.products);
      // "Me gusta la Vigor": un modelo concreto → su ficha con "Lo quiero" (no otro carrusel).
      if (mentioned.length === 1) {
        const p = mentioned[0];
        this.replies.push(...productDetails(p, this.ctx.settings.companyName));
        this.setIntent('producto', `Le interesa ${p.name}`, [p.id]);
        this.scoreDelta += 10;
        if (!c.bot.shownProductIds.includes(p.id)) c.bot.shownProductIds.push(p.id);
        c.bot.lastProductIds = [p.id];
        c.bot.awaitingSince = this.ctx.now;
        return;
      }
      if (mentioned.length) {
        this.showMentioned(mentioned);
        return;
      }
      if (/\b(otra|otras|mas opciones|más opciones|ver mas)\b/.test(norm)) return this.showOthers();
      if (/\b(ninguna|no me gusta|no gracias|no me interesa)\b/.test(norm)) return this.noneLiked();
      // Volvió a escribir después de hablar con el asesor ("hola", "gracias"): le ofrecemos otros productos.
      if (resumed) return this.startAnother(this.flow.messages.welcomeBack || '¡Hola de nuevo! 😊 Sigo aquí para ayudarte. ¿Qué otro producto te gustaría ver?');
      return this.notUnderstood(node);
    }

    // 7) Solo saludó otra vez ("Hola", "Buenas tardes"): no es un error ni un nombre; se le repite la pregunta con amabilidad.
    if (!input.buttonId && isGreeting(text)) {
      this.ask(node);
      return;
    }

    // 8) Responder la pregunta actual.
    const answered = this.answer(node, input, text);
    if (answered) return;

    // 8) No contestó la pregunta pero mencionó un producto: lo mostramos y seguimos.
    const mentioned = detectProducts(text, this.ctx.products);
    if (mentioned.length) {
      this.showMentioned(mentioned);
      this.ask(this.walk(node.id));
      return;
    }
    this.notUnderstood(node);
  }

  // -------------------------------------------------------------------------

  private detectSignals(norm: string, input: EngineInput): void {
    const c = this.conv;
    if (this.flow.priorityKeywords.some((k) => includesWord(norm, k)) && c.priority !== 'alta') {
      c.priority = 'alta';
      if (!c.tags.includes('gym')) c.tags.push('gym');
      this.notes.push('Prioridad alta: gimnasio o compra de varias máquinas.');
    }
    for (const [word, label] of PAYMENT_WORDS) {
      if (includesWord(norm, word)) {
        c.fields.formaPago = label;
        this.scoreDelta += 10;
        break;
      }
    }
    if (input.isMedia && STAGE_ORDER[c.stage] >= STAGE_ORDER['cotizacion']) {
      this.setIntent('pago', 'Envió una imagen: posible comprobante de pago');
      this.scoreDelta += 15;
    }
    if (!c.botActive) {
      // Aun con el bot apagado, el asesor ve las intenciones.
      const trig = this.flow.triggers.find((t) => t.keywords.some((k) => includesWord(norm, k)));
      if (trig) {
        this.scoreDelta += trig.score;
        this.setIntent(trig.intent, trig.label);
        if (trig.moveTo) this.moveStage(trig.moveTo);
      }
      const mentioned = detectProducts(norm, this.ctx.products);
      if (mentioned.length) this.setIntent('producto', `Pregunta por ${mentioned[0].subcategory}`, mentioned.map((p) => p.id));
    }
  }

  /** Preguntas marcadas "prefill" que el cliente ya respondió sin que se las hicieran ("paneles para mi finca"). */
  private prefill(norm: string): void {
    const c = this.conv;
    for (const n of this.flow.nodes) {
      if (!n.prefill || n.kind !== 'question' || n.parse !== 'choice' || !n.field || n.field === 'nombre_ciudad') continue;
      if (n.id === c.bot.nodeId || this.fieldFilled(n)) continue;
      const opt = this.optionsOf(n).find((o) => o.value !== 'no-sabe' && (o.synonyms ?? []).some((s) => includesWord(norm, s)));
      if (!opt) continue;
      (c.fields as Record<string, unknown>)[n.field] = opt.value;
      if (n.field === 'categoria' && !c.tags.includes(opt.value)) c.tags.push(opt.value);
    }
  }

  private node(id: string | undefined): FlowNode | undefined {
    // Las preguntas básicas por defecto (ciudad, cantidad) existen aunque un flujo antiguo no las tenga guardadas.
    return this.flow.nodes.find((n) => n.id === id) ?? DEFAULT_FLOW.nodes.find((n) => n.id === id && n.route === 'basicas');
  }

  private fieldFilled(node: FlowNode): boolean {
    const f = this.conv.fields;
    if (!node.field) return false;
    if (node.field === 'nombre_ciudad') return !!f.ciudad;
    return f[node.field] !== undefined && f[node.field] !== '';
  }

  /** Avanza desde un nodo saltando las preguntas que ya tienen respuesta. */
  private walk(fromId: string | undefined): FlowNode {
    let n = this.node(fromId);
    const seen = new Set<string>();
    while (n && n.kind === 'question' && this.fieldFilled(n) && !seen.has(n.id)) {
      seen.add(n.id);
      const val = n.field && n.field !== 'nombre_ciudad' ? String(this.conv.fields[n.field] ?? '') : '';
      const opt = this.optionsOf(n).find((o) => o.value === val);
      n = this.node(opt?.next ?? n.next);
    }
    return n ?? this.node('handoff')!;
  }

  /**
   * Hace la siguiente pregunta. `intro` va en la MISMA burbuja (un solo mensaje que guía al cliente);
   * `replace` reemplaza el texto de la pregunta (las opciones se mantienen).
   */
  private ask(node: FlowNode, intro?: string, replace?: string): void {
    const c = this.conv;
    if (node.kind === 'recommend' || node.kind === 'handoff') {
      if (intro) this.say(intro);
      return node.kind === 'recommend' ? this.recommendNow(false) : this.handoff('Completó la calificación', undefined, true);
    }
    c.bot.nodeId = node.id;
    c.bot.retries = 0;
    c.bot.awaitingSince = this.ctx.now;
    const opts = this.optionsOf(node);
    // El saludo completo solo va una vez: si ya hubo mensajes, se pregunta directo.
    const isStart = node.id === this.flow.startNode;
    const repeatGreeting = isStart && ((c.bot.inboundCount ?? 0) > 1 || this.replies.length > 0 || !!intro);
    if (isStart && !repeatGreeting && !replace) this.greeted = true;
    // Si ya sabemos la ciudad, solo se pide el nombre (y al revés).
    const knowCity = !!c.fields.ciudad && c.fields.ciudad !== NO_CITY;
    const askAgain = knowCity && !c.bot.nameGiven
      ? 'Para atenderte mejor, ¿cómo te llamas? 😊'
      : this.flow.messages.askNameAgain || 'Para atenderte mejor, ¿cómo te llamas y desde qué ciudad nos escribes?';
    const question = this.fill(replace ?? (repeatGreeting ? askAgain : node.message));
    const message = intro ? `${this.fill(intro)}\n${question}` : question;
    if (node.display === 'buttons' && opts.length && opts.length <= 3) {
      this.replies.push({ type: 'buttons', text: message, buttons: opts.map((o) => ({ id: o.id, title: o.title })) });
    } else if ((node.display === 'list' || node.display === 'buttons') && opts.length) {
      this.replies.push({
        type: 'list',
        text: message,
        listButton: node.listButton || 'Ver opciones',
        buttons: opts.map((o) => ({ id: o.id, title: o.title, description: o.description })),
      });
    } else {
      this.say(message);
    }
  }

  private answer(node: FlowNode, input: EngineInput, text: string): boolean {
    const c = this.conv;
    const norm = normalize(text);
    let next: string | undefined = node.next;
    let ack: string | undefined;

    const options = this.optionsOf(node);
    if (node.parse === 'choice' && options.length) {
      const opt = this.matchOption(options, input, norm);
      if (!opt) return false;
      if (node.field && node.field !== 'nombre_ciudad') (c.fields as Record<string, unknown>)[node.field] = opt.value;
      if (opt.next) next = opt.next;
      if (node.field === 'categoria' && opt.value !== 'no-sabe' && !c.tags.includes(opt.value)) c.tags.push(opt.value);
      if (node.field === 'uso') {
        const tag = opt.value === 'hogar' ? 'hogar' : 'gym';
        if (!c.tags.includes(tag)) c.tags.push(tag);
        if (tag === 'gym') {
          c.priority = 'alta';
          // Gimnasio o negocio: lo atiende un asesor enseguida (aunque el flujo guardado siga con más preguntas).
          this.handoff(`Eligió "${opt.title.replace(/^[^\p{L}\d]+/u, '')}"`);
          return true;
        }
      }
      if (opt.value === 'no-sabe') {
        this.handoff('No sabe qué necesita');
        return true;
      }
      // Opción que lleva directo al traspaso (ej. "Gimnasio/negocio"): pasa al asesor enseguida, sin más preguntas.
      if (opt.next && this.node(opt.next)?.kind === 'handoff') {
        this.handoff(`Eligió "${opt.title.replace(/^[^\p{L}\d]+/u, '')}"`);
        return true;
      }
      // "¿Tienen mancuernas?" responde también la pregunta siguiente (qué tipo de peso libre): no se la hacemos.
      const after = !input.buttonId ? this.node(next) : undefined;
      if (after?.kind === 'question' && after.parse === 'choice' && after.field && after.field !== 'nombre_ciudad' && !this.fieldFilled(after)) {
        const opt2 = this.matchOption(this.optionsOf(after), input, norm);
        if (opt2 && opt2.value !== 'no-sabe') {
          (c.fields as Record<string, unknown>)[after.field] = opt2.value;
          next = opt2.next ?? after.next;
        }
      }
    } else if (node.parse === 'number') {
      const m = text.replace(',', '.').match(/\d+(\.\d+)?/);
      if (!m) return false;
      let n = parseFloat(m[0]);
      if (node.field === 'alturaTecho' && n < 10) n = Math.round(n * 100);
      if (node.field && node.field !== 'nombre_ciudad') (c.fields as Record<string, unknown>)[node.field] = n;
    } else if (node.parse === 'name_city') {
      const { name, city } = parseNameCity(text, [this.ctx.settings.freeShippingCity]);
      if (!name && !city) return false;
      if (name) ack = this.setName(name);
      // Si solo dijo su nombre, se conserva la ciudad que ya conocíamos (no se vuelve a preguntar).
      if (city) this.setCity(city);
      else if (!c.fields.ciudad) this.setCity(NO_CITY);
    } else if (node.parse === 'city') {
      // "Bosconia" o "María, de Valledupar": se toma la ciudad (y el nombre si aún no lo había dicho).
      if (norm.length < 2) return false;
      const { name, city } = parseNameCity(text, [this.ctx.settings.freeShippingCity]);
      if (city && name && !c.bot.nameGiven) ack = this.setName(name);
      this.setCity(city ?? titleCase(text.trim().replace(/^(?:de|desde|en)\s+/i, '').slice(0, 60)));
    } else {
      if (norm.length < 1 && !input.isMedia) return false;
      // Una foto (p. ej. el recibo de luz) también responde la pregunta: el asesor la ve en el chat.
      const value = input.isMedia ? MEDIA_LABEL[input.mediaKind ?? 'image'] ?? '📎 Envió un archivo' : text.trim();
      if (node.field && node.field !== 'nombre_ciudad') (c.fields as Record<string, unknown>)[node.field] = value;
    }
    this.scoreDelta += 3;
    // La cantidad es del producto del pedido que la estaba esperando (o del próximo que elija).
    if (node.field === 'cantidad') {
      const waiting = c.cart?.find((i) => !i.qty);
      c.bot.qtyUsed = !!waiting;
      if (waiting) waiting.qty = String(c.fields.cantidad);
      if (c.cart?.length) c.value = cartValue(c.cart);
      else if (c.fields.modeloInteres) {
        const p = this.ctx.products.find((x) => x.name === c.fields.modeloInteres);
        if (p) c.value = p.price * (parseInt(String(c.fields.cantidad), 10) || 1);
      }
    }
    // Faltaban datos para pasar al asesor: se sigue pidiendo lo que falte o se hace el traspaso.
    if (c.bot.pendingHandoff) {
      this.continuePending(ack);
      return true;
    }
    // Los datos "de inicio" van antes que el resto de preguntas.
    const early = this.missing('inicio');
    if (early && early.key !== 'producto' && early.nodeId !== node.id) {
      this.askRequired(early, ack);
      return true;
    }
    // Las preguntas básicas no tienen "siguiente": se retoma el flujo desde el inicio (saltando lo ya respondido).
    if (!next && node.route === 'basicas') next = this.flow.startNode;
    // "Soy Mario de Valledupar, ¿tienen spinning?": guardamos la respuesta y además mostramos el producto.
    if (node.parse !== 'choice') {
      const mentioned = detectProducts(text, this.ctx.products);
      if (mentioned.length) this.showMentioned(mentioned);
    }
    // Sigue con las preguntas del camino actual. Antes de recomendar o pasar al asesor, completa
    // lo que quedó sin preguntar del inicio (si el cliente empezó por "quiero comprar…", el nombre y la ciudad).
    const fromNext = this.walk(next);
    if (fromNext.kind !== 'question') {
      const pending = this.walk(this.flow.startNode);
      if (pending.kind === 'question') {
        this.ask(pending, ack);
        return true;
      }
    }
    this.ask(fromNext, ack);
    return true;
  }

  private matchOption(options: FlowOption[], input: EngineInput, norm: string): FlowOption | undefined {
    if (input.buttonId) {
      const byId = options.find((o) => o.id === input.buttonId);
      if (byId) return byId;
    }
    return (
      options.find((o) => normalize(o.title) === norm || normalize(o.value) === norm) ??
      options.find((o) => (o.synonyms ?? []).some((s) => includesWord(norm, s))) ??
      options.find((o) => norm.length > 2 && normalize(o.title).includes(norm))
    );
  }

  private say(text: string): void {
    this.replies.push({ type: 'text', text: this.fill(text) });
  }

  /** Reemplaza {empresa} (nombre del negocio) y {bot} (nombre del vendedor virtual). */
  private fill(text: string): string {
    return (text ?? '').replace(/\{empresa\}/g, this.ctx.settings.companyName || '').replace(/\{bot\}/g, personaOf(this.flow).botName);
  }

  // -------------------------------------------------------------------------
  // Datos obligatorios del vendedor
  // -------------------------------------------------------------------------

  /** Datos obligatorios que el bot puede pedir (el producto se pide con el catálogo; los demás, con su pregunta). */
  private required(): RequiredDatum[] {
    return requiredOf(this.flow).filter((r) => r.key === 'producto' || !!this.node(r.nodeId));
  }

  private missing(when?: RequiredDatum['when']): RequiredDatum | undefined {
    return missingRequired(this.conv, this.required(), when);
  }

  /** Pide un dato obligatorio. */
  private askRequired(r: RequiredDatum, intro?: string): void {
    if (r.key === 'producto') return this.askWhichProduct(intro);
    this.ask(this.node(r.nodeId)!, intro);
  }

  /** "¿Cuál de estas te interesa?": muestra el catálogo para que elija un modelo (o pregunta la categoría). */
  private askWhichProduct(intro?: string): void {
    const c = this.conv;
    if (!c.fields.categoria || c.fields.categoria === 'no-sabe') {
      const catNode = this.flow.nodes.find((n) => n.field === 'categoria' && n.kind === 'question');
      if (catNode) return this.ask(catNode, intro, this.flow.messages.askProduct || '¿Qué producto te interesa?');
    }
    const withIntro = (t: string) => (intro ? `${intro}\n${t}` : t);
    // Si acaba de ver hasta 3 opciones, no se repite el carrusel: botones con los nombres de esos modelos.
    const seen = c.bot.lastProductIds.map((id) => this.ctx.products.find((p) => p.id === id)).filter((p): p is Product => !!p);
    if (seen.length >= 1 && seen.length <= 3) {
      this.replies.push({
        type: 'buttons',
        text: withIntro(this.flow.messages.askWhichSeen || '¿Cuál de las opciones que te mostré te interesa? 👇'),
        buttons: seen.map((p) => ({ id: BTN.select + p.id, title: p.name })),
      });
    } else {
      const list = recommend(c, this.ctx.products, this.flow.maxOptions);
      if (!list.length) return this.handoff('No hay productos que cumplan los requisitos');
      this.say(withIntro(this.flow.messages.askWhichProduct || '¿Cuál de estas te interesa? Toca *Lo quiero* en la que prefieras 👇'));
      this.pushCarousel(list);
    }
    c.bot.nodeId = 'recomendar';
    c.bot.retries = 0;
    c.bot.awaitingSince = this.ctx.now;
  }

  /** Guarda el nombre que dio el cliente y devuelve el saludo de reconocimiento. */
  private setName(name: string): string {
    this.conv.name = name;
    this.conv.bot.nameGiven = true;
    return (this.flow.messages.nameAck || 'Mucho gusto, {nombre} 😊').replace(/\{nombre\}/g, name.split(' ')[0]);
  }

  /** Guarda la ciudad y marca si está fuera de la zona de envío gratis. */
  private setCity(city: string): void {
    const c = this.conv;
    c.fields.ciudad = city;
    const freeCity = normalize(this.ctx.settings.freeShippingCity);
    const outside = city !== NO_CITY && !!freeCity && !normalize(city).includes(freeCity);
    if (outside && !c.tags.includes('fuera-de-valledupar')) c.tags.push('fuera-de-valledupar');
    // Corrigió la ciudad y ahora sí está en la zona de envío gratis: se quita la etiqueta.
    if (!outside && city !== NO_CITY) c.tags = c.tags.filter((t) => t !== 'fuera-de-valledupar');
  }

  /**
   * "Me llamo Joel" / "soy de Bosconia" en medio de otra pregunta: corrige el dato, lo confirma
   * y vuelve a hacer la pregunta en la que iba. Devuelve false si el mensaje no era una corrección.
   */
  private correctData(text: string, node: FlowNode): boolean {
    const c = this.conv;
    const fix = parseCorrection(text, [this.ctx.settings.freeShippingCity]);
    const sameName = !!fix.name && c.bot.nameGiven && normalize(fix.name) === normalize(c.name);
    const sameCity = !!fix.city && normalize(fix.city) === normalize(String(c.fields.ciudad ?? ''));
    if ((!fix.name || sameName) && (!fix.city || sameCity)) return false;
    const before = `${c.name} / ${c.fields.ciudad ?? NO_CITY}`;
    if (fix.name && !sameName) {
      // Había respondido al revés ("Valledupar, Joel"): si su nombre real quedó como ciudad, la ciudad era el "nombre".
      const oldName = c.bot.nameGiven ? c.name : '';
      if (!fix.city && oldName && normalize(String(c.fields.ciudad ?? '')) === normalize(fix.name)) fix.city = oldName;
      this.setName(fix.name);
    }
    if (fix.city) this.setCity(fix.city);
    this.notes.push(`El cliente corrigió sus datos: ${before} → ${c.name} / ${c.fields.ciudad ?? NO_CITY}.`);
    const nombre = c.name.split(' ')[0];
    const ack = fix.name && !sameName
      ? `¡Gracias, ${nombre}! Ya lo corregí 😊${fix.city ? ` (ciudad: ${c.fields.ciudad})` : ''}`
      : `Listo, ${nombre}, ya anoté que nos escribes desde ${c.fields.ciudad} 😊`;
    if (node.kind === 'question') this.ask(node, ack);
    else this.say(ack);
    return true;
  }

  /** Hay un traspaso en espera: pide el siguiente dato que falte o, si ya están todos, pasa al asesor. */
  private continuePending(intro?: string): void {
    const pending = this.conv.bot.pendingHandoff!;
    const miss = this.missing();
    if (miss) return this.askRequired(miss, intro);
    if (intro) this.say(intro);
    this.handoff(pending.reason, pending.intent, false, pending.offerMore);
  }

  /** Opciones de una pregunta: escritas a mano o tomadas de las categorías del catálogo. */
  private optionsOf(node: FlowNode): FlowOption[] {
    if (node.optionsFrom === 'categories') {
      return (this.ctx.settings.catalog?.categories ?? []).slice(0, 10).map((cat) => ({
        id: 'cat_' + cat.id,
        title: cat.name.slice(0, 24),
        description: cat.subcategories.slice(0, 4).join(', ').slice(0, 72) || undefined,
        value: cat.id,
        synonyms: [cat.name, ...cat.subcategories],
      }));
    }
    return node.options ?? [];
  }

  private setIntent(type: IntentAlert['type'], text: string, productIds?: string[]): void {
    const ids = productIds ?? (this.conv.bot.lastProductIds.length ? this.conv.bot.lastProductIds : undefined);
    this.conv.intent = { type, text, productIds: ids, at: this.ctx.now };
  }

  private moveStage(stage: StageId): void {
    const c = this.conv;
    if (STAGE_ORDER[stage] > STAGE_ORDER[c.stage] || c.stage === 'perdido') {
      const from = stageDef(c.stage)?.name;
      const to = stageDef(stage)?.name;
      c.stage = stage;
      c.stageChangedAt = this.ctx.now;
      this.notes.push(`Etapa: ${from} → ${to}`);
    }
  }

  private showMentioned(mentioned: Product[]): void {
    const c = this.conv;
    const first = mentioned[0];
    if (!c.fields.categoria) c.fields.categoria = first.category;
    if (!c.fields.subcategoria && mentioned.every((p) => p.subcategory === first.subcategory)) c.fields.subcategoria = first.subcategory;
    if (!c.tags.includes(first.category)) c.tags.push(first.category);
    const list = recommend(c, mentioned, this.flow.maxOptions, []);
    const shown = list.length ? list : mentioned.slice(0, this.flow.maxOptions);
    this.setIntent('producto', `Quiere ver ${first.subcategory}`, shown.map((p) => p.id));
    this.scoreDelta += 10;
    this.say(this.flow.messages.productIntro);
    // Vista rápida: no cuenta como "ya mostrado" para que la recomendación final pueda incluirlos.
    this.replies.push({ type: 'carousel', text: '', cards: shown.map((p) => productCard(p)) });
    c.bot.lastProductIds = shown.map((p) => p.id);
  }

  private pushCarousel(list: Product[]): void {
    const c = this.conv;
    this.replies.push({ type: 'carousel', text: '', cards: list.map((p) => productCard(p)) });
    c.bot.shownProductIds = Array.from(new Set([...c.bot.shownProductIds, ...list.map((p) => p.id)]));
    c.bot.lastProductIds = list.map((p) => p.id);
  }

  private recommendNow(others: boolean): void {
    const c = this.conv;
    const list = recommend(c, this.ctx.products, this.flow.maxOptions, c.bot.shownProductIds);
    if (!list.length) {
      if (!c.bot.shownProductIds.length) return this.handoff('No hay productos que cumplan los requisitos');
      this.say(this.flow.messages.noMoreOptions);
      return this.handoff('Ya vio todas las opciones');
    }
    const node = this.node('recomendar');
    this.say(others ? this.flow.messages.showOthers : node?.message ?? '');
    this.pushCarousel(list);
    this.replies.push({
      type: 'buttons',
      text: '¿Te gusta alguna? Toca *Ver detalles* para ver la ficha técnica.',
      buttons: [
        { id: BTN.more, title: 'Ver otras opciones' },
        { id: BTN.none, title: 'Ninguna me gusta' },
      ],
    });
    c.bot.nodeId = 'recomendar';
    c.bot.retries = 0;
    c.bot.awaitingSince = this.ctx.now;
    this.scoreDelta += 10;
    this.setIntent('producto', `Vio ${list.length} opción(es) de ${c.fields.subcategoria ?? c.fields.categoria ?? 'productos'}`, list.map((p) => p.id));
  }

  private showOthers(): void {
    this.recommendNow(true);
  }

  private noneLiked(): void {
    const c = this.conv;
    this.say(this.flow.messages.noneLiked);
    c.bot.nodeId = 'recomendar';
    c.bot.awaitingSince = this.ctx.now;
    this.scoreDelta -= 10;
  }

  private handleProductButton(id: string): boolean {
    const c = this.conv;
    if (id.startsWith(BTN.details)) {
      const p = this.ctx.products.find((x) => x.id === id.slice(BTN.details.length));
      if (!p) return false;
      this.replies.push(...productDetails(p, this.ctx.settings.companyName));
      this.setIntent('producto', `Vio la ficha de ${p.name}`, [p.id]);
      this.scoreDelta += 10;
      if (!c.bot.shownProductIds.includes(p.id)) c.bot.shownProductIds.push(p.id);
      c.bot.lastProductIds = [p.id];
      if (c.bot.nodeId !== 'recomendar' && c.bot.nodeId) {
        // Seguía calificando: recordamos la pregunta pendiente.
        const pending = this.node(c.bot.nodeId);
        if (pending && pending.kind === 'question') this.ask(pending);
      } else {
        c.bot.nodeId = 'recomendar';
      }
      c.bot.awaitingSince = this.ctx.now;
      return true;
    }
    if (id.startsWith(BTN.select)) {
      const p = this.ctx.products.find((x) => x.id === id.slice(BTN.select.length));
      if (!p) return false;
      this.chooseProduct(p, '');
      return true;
    }
    if (id.startsWith(BTN.variant)) {
      const hit = parseVariantButton(id, this.ctx.products);
      if (!hit) return false;
      this.selectProduct(hit.product, hit.variant);
      return true;
    }
    if (id === BTN.more) {
      this.showOthers();
      return true;
    }
    if (id === BTN.none) {
      this.noneLiked();
      return true;
    }
    return false;
  }

  /** Vuelve a la pregunta pendiente (o al saludo) sin contar un "no entendí". */
  private resume(): void {
    const c = this.conv;
    const back = this.flow.messages.backToFlow || 'Ahora sí, sigamos 😊';
    if (c.bot.nodeId === CART_NODE) return this.askMore(c.bot.pendingHandoff?.reason ?? 'Pedido listo', back);
    const waiting = c.bot.nodeId === VARIANT_NODE && this.ctx.products.find((p) => p.id === c.bot.pendingVariant);
    if (waiting) return this.askVariant(waiting, back);
    if (c.bot.nodeId === CITA_DAY_NODE) return this.askCitaDay(c.bot.citaKind ?? 'tienda', back);
    if (c.bot.nodeId === CITA_TIME_NODE && c.bot.citaDia) return this.askCitaTime(c.bot.citaKind ?? 'tienda', c.bot.citaDia, back);
    const node = this.node(c.bot.nodeId);
    if (!c.bot.nodeId || !node) {
      const start = this.walk(this.flow.startNode);
      if (start.kind === 'question') this.ask(start, c.bot.inboundCount === 1 ? undefined : back);
      return;
    }
    if (node.kind === 'question') return this.ask(node, back);
    if (node.kind === 'recommend' && (c.bot.lastProductIds.length || c.bot.shownProductIds.length)) {
      this.replies.push({
        type: 'buttons',
        text: '¿Te gusta alguna de las opciones que te mostré? Toca *Lo quiero* en la tarjeta o *Ver detalles*.',
        buttons: [
          { id: BTN.more, title: 'Ver otras opciones' },
          { id: BTN.none, title: 'Ninguna me gusta' },
        ],
      });
      c.bot.awaitingSince = this.ctx.now;
    }
  }

  private notUnderstood(node: FlowNode): void {
    const c = this.conv;
    c.bot.retries += 1;
    if (c.bot.retries >= this.flow.maxRetries) {
      this.handoff('El bot no entendió dos veces seguidas');
      return;
    }
    this.say(this.flow.messages.notUnderstood);
    const retries = c.bot.retries;
    if (node.kind === 'question') this.ask(node);
    c.bot.retries = retries;
  }

  // -------------------------------------------------------------------------
  // Pedido con varios productos
  // -------------------------------------------------------------------------

  /** "Lo quiero": con opciones, usa la que nombra el texto o pregunta cuál quiere. */
  private chooseProduct(p: Product, text: string): void {
    if (!hasVariants(p)) return this.selectProduct(p);
    const v = matchVariant(p, text);
    if (v) return this.selectProduct(p, v);
    this.conv.bot.retries = 0;
    this.scoreDelta += 10;
    this.setIntent('compra', `Quiere ${p.name}; falta elegir ${(p.variantName || 'la opción').toLowerCase()}`, [p.id]);
    this.askVariant(p);
  }

  /** Producto (y opción) elegidos: van al pedido y sigue hacia el asesor. */
  private selectProduct(p: Product, v?: ProductVariant): void {
    const c = this.conv;
    this.addToCart(p, v);
    c.bot.pendingVariant = undefined;
    this.scoreDelta += 25;
    this.scoreFloor = this.ctx.settings.hotThreshold || 70;
    const name = v ? `${p.name} · ${v.label}` : p.name;
    this.setIntent('compra', `Eligió ${name}`, [p.id]);
    if ((v?.availability ?? p.availability) === 'agotado' && !c.tags.includes('agotado')) c.tags.push('agotado');
    const reason = c.cart!.length > 1 ? `Pedido de ${c.cart!.length} productos` : `Eligió ${name}`;
    this.handoff(reason, 'compra', true, true);
  }

  /** "¿Qué peso de Mancuernas quieres?": botones, lista o, si son muchas (WhatsApp admite 10), las escribe. */
  private askVariant(p: Product, intro?: string): void {
    const c = this.conv;
    const options = p.variants ?? [];
    c.bot.pendingVariant = p.id;
    c.bot.nodeId = VARIANT_NODE;
    c.bot.awaitingSince = this.ctx.now;
    c.bot.lastProductIds = [p.id];
    const question = (this.flow.messages.askVariant || '¿Qué {opcion} de {producto} quieres? 😊')
      .replace(/\{opcion\}/g, (p.variantName || 'opción').toLowerCase())
      .replace(/\{producto\}/g, p.name);
    const text = this.fill(intro ? `${intro}\n${question}` : question);
    const buttons = options.map((v) => ({
      id: variantButtonId(p, v), title: v.label,
      ...((v.availability ?? p.availability) === 'agotado' ? { description: 'Agotado · se puede apartar' } : {}),
    }));
    if (options.length <= 3) this.replies.push({ type: 'buttons', text, buttons });
    else if (options.length <= 10) this.replies.push({ type: 'list', text, listButton: 'Ver opciones', buttons });
    else this.say(`${text}\n${options.map((v) => v.label).join(', ')}`);
  }

  /** Respuesta escrita a "¿qué peso quieres?" (los botones se atienden antes). */
  private handleVariant(text: string, norm: string): void {
    const c = this.conv;
    const p = this.ctx.products.find((x) => x.id === c.bot.pendingVariant);
    if (!p) {
      c.bot.nodeId = 'recomendar';
      return this.say(this.flow.messages.notUnderstood);
    }
    const v = matchVariant(p, text);
    if (v) return this.selectProduct(p, v);
    const other = detectProducts(text, this.ctx.products).filter((x) => x.id !== p.id);
    if (other.length || /\b(ninguna|ninguno|no gracias|no quiero|no me interesa)\b/.test(norm)) {
      c.bot.pendingVariant = undefined;
      c.bot.nodeId = 'recomendar';
      c.bot.awaitingSince = this.ctx.now;
      return other.length ? this.showMentioned(other) : this.noneLiked();
    }
    c.bot.retries += 1;
    if (c.bot.retries >= this.flow.maxRetries) {
      c.bot.pendingVariant = undefined;
      c.fields.modeloInteres = p.name;
      return this.handoff(`Quiere ${p.name} y no se entendió ${(p.variantName || 'la opción').toLowerCase()}`);
    }
    this.askVariant(p, this.flow.messages.notUnderstood);
  }

  /** Agrega el producto al pedido (sin borrar lo que ya eligió). Cada opción cuenta por separado. */
  private addToCart(p: Product, v?: ProductVariant): void {
    const c = this.conv;
    const cart = c.cart ?? [];
    if (!cart.some((i) => i.productId === p.id && i.variantId === v?.id)) {
      // La cantidad que ya dijo vale para este producto solo si no se usó en otro: si no, se le vuelve a preguntar.
      const qty = c.fields.cantidad && !c.bot.qtyUsed ? String(c.fields.cantidad) : '';
      if (qty) c.bot.qtyUsed = true;
      else delete c.fields.cantidad;
      cart.push({ productId: p.id, ...(v ? { variantId: v.id } : {}), name: v ? `${p.name} · ${v.label}` : p.name, price: v?.price ?? p.price, qty });
    }
    c.cart = cart;
    c.fields.modeloInteres = p.name;
    c.fields.disponibilidad = v?.availability ?? p.availability;
    if (!c.fields.categoria) c.fields.categoria = p.category;
    if (!c.fields.subcategoria) c.fields.subcategoria = p.subcategory;
    c.value = cartValue(cart);
    c.bot.lastProductIds = [p.id];
  }

  /** "¡Listo! Tu pedido: … ¿Te interesa alguno de nuestros otros productos?" */
  private askMore(reason: string, intro?: string): void {
    const c = this.conv;
    c.bot.pendingHandoff = { reason, intent: 'compra' };
    c.bot.nodeId = CART_NODE;
    c.bot.retries = 0;
    c.bot.awaitingSince = this.ctx.now;
    const pedido = '• ' + cartText(c.cart ?? [], '\n• ');
    const text = (this.flow.messages.askMore || '¡Listo! 🛒 Tu pedido va así:\n{pedido}\n\n¿Te interesa alguno de nuestros otros productos?').replace(/\{pedido\}/g, pedido);
    this.replies.push({
      type: 'buttons',
      text: this.fill(intro ? `${intro}\n${text}` : text),
      buttons: [
        { id: BTN.cartMore, title: 'Sí, ver otros' },
        { id: BTN.cartDone, title: 'No, es todo' },
      ],
    });
  }

  /** Respuesta a "¿te interesa alguno de nuestros otros productos?". */
  private handleCart(input: EngineInput, text: string, norm: string): void {
    const c = this.conv;
    const reason = c.bot.pendingHandoff?.reason ?? 'Pedido listo';
    // "También quiero unas mancuernas": se las mostramos de una vez.
    // Un producto con opciones puede volver a pedirse con otra opción.
    const mentioned = input.buttonId ? [] : detectProducts(text, this.ctx.products).filter((p) => hasVariants(p) || !c.cart?.some((i) => i.productId === p.id));
    const other = mentioned.length === 1 ? matchVariant(mentioned[0], text) : undefined;
    if (other) return this.selectProduct(mentioned[0], other);
    if (mentioned.length) {
      this.resetInterest();
      this.showMentioned(mentioned);
      this.say('Toca *Lo quiero* en la que quieras agregar a tu pedido 😊');
      c.bot.nodeId = 'recomendar';
      c.bot.awaitingSince = this.ctx.now;
      return;
    }
    const done = input.buttonId === BTN.cartDone || (!input.buttonId && /\b(no|nada|es todo|eso es todo|listo|solo eso|asi esta bien|ya)\b/.test(norm));
    const more = input.buttonId === BTN.cartMore || (!input.buttonId && /\b(si|claro|dale|otro|otra|otros|otras|agregar|anadir|sumar|tambien|mas|ver)\b/.test(norm));
    // "También 20 kg": otra opción del último producto que eligió.
    const lastId = c.cart?.[c.cart.length - 1]?.productId;
    const last = this.ctx.products.find((p) => p.id === lastId);
    const again = last && !done && !input.buttonId ? matchVariant(last, text) : undefined;
    if (last && again && !c.cart?.some((i) => i.productId === last.id && i.variantId === again.id)) return this.selectProduct(last, again);
    if (more && !done) return this.startAnother();
    // "No, es todo" o cualquier otra respuesta: quien ya eligió no se queda esperando.
    this.handoff(reason, 'compra');
  }

  /** Le interesan otros productos: vuelve a preguntar qué busca (conserva sus datos y el pedido). */
  private startAnother(message?: string): void {
    const c = this.conv;
    this.resetInterest();
    const msg = message ?? (this.flow.messages.addAnother || '¡Claro! 😊 ¿Qué otro producto te gustaría ver?');
    const catNode = this.flow.nodes.find((n) => n.field === 'categoria' && n.kind === 'question');
    if (catNode) return this.ask(catNode, undefined, msg);
    this.say(msg);
    c.bot.nodeId = 'recomendar';
    c.bot.awaitingSince = this.ctx.now;
  }

  /** Olvida el producto que estaba buscando (no el pedido) para buscar otro. */
  private resetInterest(): void {
    const c = this.conv;
    delete c.fields.categoria;
    delete c.fields.subcategoria;
    c.bot.shownProductIds = [];
    c.bot.lastProductIds = [];
    c.bot.pendingHandoff = null;
  }

  /** Tiempo de espera vencido en "¿otro producto?": pasa al asesor con el pedido. */
  closeCart(): void {
    this.handoff(this.conv.bot.pendingHandoff?.reason ?? 'Pedido listo', 'compra');
  }

  /**
   * Pasa la conversación a un asesor. Si es una venta (`requireData`), primero se asegura de tener los datos
   * obligatorios: si falta alguno lo pide y deja el traspaso en espera hasta completarlos.
   * Soporte, pagos, "quiero hablar con alguien" y "no entendí" pasan siempre de inmediato.
   */
  private handoff(reason: string, intent?: IntentType, requireData = false, offerMore = false): void {
    const c = this.conv;
    if (requireData) {
      const miss = this.missing();
      if (miss) {
        c.bot.pendingHandoff = { reason, intent, ...(offerMore ? { offerMore } : {}) };
        return this.askRequired(miss);
      }
    }
    // Acaba de elegir un producto: antes de pasar al asesor, ¿le interesa alguno de los otros productos?
    if (offerMore && c.cart?.length && this.flow.askMoreProducts !== false) return this.askMore(reason);
    c.bot.pendingHandoff = null;
    const s = this.ctx.settings;
    const open = isOpen(s, this.ctx.now);
    const node = this.node('handoff');
    // Garantía, pagos o "quiero hablar con alguien" no son una venta: mensaje propio y sin carrusel.
    const service = intent === 'soporte' || intent === 'pago' || intent === 'humano' ? intent : null;
    // Si aún no vio productos y sabemos qué busca, le mostramos opciones mientras tanto.
    const extra = !service && !c.bot.shownProductIds.length && !c.bot.lastProductIds.length && !c.fields.modeloInteres && c.fields.categoria && c.fields.categoria !== 'no-sabe'
      ? recommend(c, this.ctx.products, this.flow.maxOptions)
      : [];
    if (extra.length) {
      this.say(this.flow.messages.handoff);
      this.replies.push({ type: 'carousel', text: '', cards: extra.map((p) => productCard(p, false)) });
      c.bot.shownProductIds = extra.map((p) => p.id);
      c.bot.lastProductIds = extra.map((p) => p.id);
    } else if (service) {
      this.say(this.fill(this.flow.messages[SERVICE_HANDOFF[service].key] || SERVICE_HANDOFF[service].text));
    } else {
      this.say(node?.message ?? this.flow.messages.handoff);
    }
    const citas = citasOf(this.flow);
    const upcoming = c.cita && c.cita.status === 'agendada' && c.cita.at > this.ctx.now;
    if (!service && citas.enabled && citas.offerOnHandoff && !upcoming && !this.noCitaOffer) {
      this.replies.push({
        type: 'buttons',
        text: this.fill(citas.messages.offer),
        buttons: [
          { id: CITA_BTN.start, title: '📅 Agendar cita' },
          { id: CITA_BTN.cannot, title: 'No puedo ir' },
        ],
      });
    }
    if (!open) this.say(s.hours.outOfHoursMessage);
    this.askOptIn();

    this.moveStage('asesor');
    c.botActive = false;
    c.bot.nodeId = 'handoff';
    c.bot.awaitingSince = undefined;
    const advisors = s.advisors.filter((a) => a.active);
    if (!c.assignedTo && advisors.length) c.assignedTo = advisors[Math.abs(hash(c.id)) % advisors.length].id;
    c.summary = buildSummary(c, this.ctx.products);
    this.notes.push(`🤝 Traspaso al asesor: ${reason}`);
    this.tasks.push({
      conversationId: c.id,
      title: `${service ? SERVICE_HANDOFF[service].task : 'Cotizar a'} ${c.name}`,
      detail: `${reason}. ${c.summary}`,
      dueAt: open ? this.ctx.now : nextOpening(s, this.ctx.now),
      done: false,
      priority: c.priority,
      assignedTo: c.assignedTo ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // Citas: en la tienda, o videollamada / video / domicilio para quien no puede venir
  // -------------------------------------------------------------------------

  /** "¿Cuánto tiempo de garantía tiene?" sobre un producto con garantía propia: responde la de ese producto. */
  private warrantyAnswer(keywords: string[], text: string): string | undefined {
    if (!keywords.some((k) => normalize(k).includes('garantia'))) return undefined;
    const mentioned = detectProducts(text, this.ctx.products);
    const last = this.conv.bot.lastProductIds.length === 1 ? this.ctx.products.find((p) => p.id === this.conv.bot.lastProductIds[0]) : undefined;
    const p = mentioned.length === 1 ? mentioned[0] : mentioned.length ? undefined : last;
    if (!p?.warranty?.trim()) return undefined;
    const w = p.warranty.trim();
    return /^sin\b/i.test(w) ? `${p.name} no tiene garantía.` : `🛡️ ${p.name} tiene ${/garant/i.test(w) ? w : `${w} de garantía`}.`;
  }

  /** ¿El bot lleva la conversación? Con el bot en pausa los botones responden, pero no se cambia en qué pregunta va. */
  private get tracking(): boolean {
    return this.conv.botActive;
  }

  /** Una sola vez, al pasar al asesor y solo en WhatsApp (el único canal con plantillas promocionales). */
  private askOptIn(): void {
    const c = this.conv;
    const cfg = { ...DEFAULT_OPT_IN, ...(this.flow.optIn ?? {}) };
    if (!cfg.enabled || c.channel !== 'whatsapp' || c.optInAt || c.optOutAt || c.bot.optInAsked) return;
    c.bot.optInAsked = true;
    this.replies.push({
      type: 'buttons',
      text: this.fill(cfg.message),
      buttons: [
        { id: OPT_IN_BTN.yes, title: 'Sí, avísenme' },
        { id: OPT_IN_BTN.no, title: 'No, gracias' },
      ],
    });
  }

  /** Respuesta a la pregunta de promociones (funciona aunque el bot esté en pausa). */
  private handleOptInButton(id: string): boolean {
    const c = this.conv;
    if (id !== OPT_IN_BTN.yes && id !== OPT_IN_BTN.no) return false;
    if (id === OPT_IN_BTN.yes) {
      c.optInAt = this.ctx.now;
      c.optOutAt = null;
      c.tags = c.tags.filter((t) => t !== OPT_OUT_TAG);
      if (!c.tags.includes(OPT_IN_TAG)) c.tags.push(OPT_IN_TAG);
      this.say(OPT_IN_REPLY.yes);
      this.notes.push('✅ Aceptó recibir promociones por WhatsApp.');
    } else {
      c.optInAt = null;
      c.tags = c.tags.filter((t) => t !== OPT_IN_TAG);
      this.say(OPT_IN_REPLY.no);
      this.notes.push('El cliente prefirió no recibir promociones: no se le enviarán plantillas de remarketing ni alertas.');
    }
    return true;
  }

  private handleCitaButton(id: string): boolean {
    const citas = citasOf(this.flow);
    if (!citas.enabled) return false;
    if (id === CITA_BTN.start) return this.startCita('tienda'), true;
    if (id === CITA_BTN.videoCall) return this.startCita('videollamada'), true;
    if (id === CITA_BTN.cannot) return this.offerAlternatives(), true;
    if (id === CITA_BTN.video) return this.sendVideo(), true;
    if (id === CITA_BTN.delivery) return this.delivery(), true;
    if (id.startsWith(CITA_BTN.day) || id.startsWith(CITA_BTN.vday)) {
      const kind: CitaKind = id.startsWith(CITA_BTN.vday) ? 'videollamada' : 'tienda';
      this.askCitaTime(kind, id.replace(/^[a-z]+_/, ''));
      return true;
    }
    if (id.startsWith(CITA_BTN.time) || id.startsWith(CITA_BTN.vtime)) {
      const t = parseTimeButton(id);
      if (!t) return false;
      this.bookCita(id.startsWith(CITA_BTN.vtime) ? 'videollamada' : 'tienda', t.key, t.minutes);
      return true;
    }
    return false;
  }

  private startCita(kind: CitaKind): void {
    const c = this.conv;
    if (this.tracking && c.bot.nodeId !== CITA_DAY_NODE && c.bot.nodeId !== CITA_TIME_NODE) c.bot.citaFrom = c.bot.nodeId;
    this.scoreDelta += 10;
    this.askCitaDay(kind);
  }

  private askCitaDay(kind: CitaKind, intro?: string): void {
    const c = this.conv;
    const citas = citasOf(this.flow);
    const days = openDays(this.ctx.settings, this.ctx.now, citas.daysAhead, citas.slotMinutes);
    if (!days.length) {
      this.noCitaOffer = true;
      return this.handoff(kind === 'videollamada' ? 'Quiere una videollamada y no hay horarios disponibles' : 'Quiere una cita y no hay horarios disponibles');
    }
    const ask = kind === 'videollamada' ? '📹 ¿Qué día te queda bien la videollamada?' : this.fill(citas.messages.askDay);
    const text = intro ? `${intro}\n${ask}` : ask;
    const rows = days.slice(0, kind === 'tienda' ? 9 : 10).map((d) => ({ id: dayButtonId(kind, d.key), title: d.title, description: d.description }));
    // En la tienda, la última fila es "No puedo ir" (video, videollamada o domicilio).
    if (kind === 'tienda') rows.push({ id: CITA_BTN.cannot, title: 'No puedo ir', description: 'Video, videollamada o envío a domicilio' });
    if (rows.length <= 3) this.replies.push({ type: 'buttons', text, buttons: rows.map(({ id, title }) => ({ id, title })) });
    else this.replies.push({ type: 'list', text, listButton: 'Ver días', buttons: rows });
    if (this.tracking) {
      c.bot.nodeId = CITA_DAY_NODE;
      c.bot.citaKind = kind;
      c.bot.awaitingSince = this.ctx.now;
    }
  }

  private askCitaTime(kind: CitaKind, key: string, intro?: string): void {
    const c = this.conv;
    const citas = citasOf(this.flow);
    const slots = slotsFor(this.ctx.settings, key, this.ctx.now, citas.slotMinutes);
    if (!slots.length) return this.askCitaDay(kind, `Ese día ya no tenemos horarios disponibles 😅`);
    const ask = (citas.messages.askTime || '').replace(/\{dia\}/g, dayLong(key));
    const text = intro ? `${intro}\n${this.fill(ask)}` : this.fill(ask);
    const rows = slots.map((m) => ({ id: timeButtonId(kind, key, m), title: timeLabel(m) }));
    if (rows.length <= 3) this.replies.push({ type: 'buttons', text, buttons: rows });
    else this.replies.push({ type: 'list', text, listButton: 'Ver horas', buttons: rows });
    if (this.tracking) {
      c.bot.nodeId = CITA_TIME_NODE;
      c.bot.citaKind = kind;
      c.bot.citaDia = key;
      c.bot.awaitingSince = this.ctx.now;
    }
  }

  /** Respuesta escrita mientras se pregunta el día o la hora. */
  private handleCitaText(text: string): void {
    const c = this.conv;
    const kind = c.bot.citaKind ?? 'tienda';
    const norm = normalize(text);
    const citas = citasOf(this.flow);
    if (kind === 'tienda' && cannotCome(text)) return this.offerAlternatives();
    if (/^(no|no gracias|mejor no|cancelar|ahora no|despues|después|luego)\b/.test(norm)) {
      c.bot.nodeId = c.bot.citaFrom ?? '';
      c.bot.citaFrom = undefined;
      c.bot.citaDia = undefined;
      c.bot.citaKind = undefined;
      this.say('Listo 😊 Cuando quieras agendamos.');
      return this.resume();
    }
    const tz = this.ctx.settings.hours.timezone;
    const days = openDays(this.ctx.settings, this.ctx.now, citas.daysAhead, citas.slotMinutes);
    const day = parseDay(text, days, dateKeyOf(this.ctx.now, tz));
    if (c.bot.nodeId === CITA_DAY_NODE) {
      if (day) {
        const t = parseTime(text, true);
        return t !== undefined ? this.bookCita(kind, day, t) : this.askCitaTime(kind, day);
      }
    } else {
      const key = day ?? c.bot.citaDia;
      const t = parseTime(text, !!day);
      if (key && t !== undefined) return this.bookCita(kind, key, t);
      if (day) return this.askCitaTime(kind, day);
    }
    c.bot.retries += 1;
    if (c.bot.retries > this.flow.maxRetries) {
      this.noCitaOffer = true;
      return this.handoff(kind === 'videollamada' ? 'Quiere una videollamada y no se entendió la fecha' : 'Quiere una cita y no se entendió la fecha');
    }
    const sorry = c.bot.nodeId === CITA_DAY_NODE ? 'No te entendí el día 😅 Elige uno de la lista:' : 'No te entendí la hora 😅 Elige una de la lista:';
    if (c.bot.nodeId === CITA_TIME_NODE && c.bot.citaDia) this.askCitaTime(kind, c.bot.citaDia, sorry);
    else this.askCitaDay(kind, sorry);
  }

  private bookCita(kind: CitaKind, key: string, minutes: number): void {
    const c = this.conv;
    const s = this.ctx.settings;
    if (!isValidSlot(s, key, minutes, this.ctx.now)) return this.askCitaTime(kind, key, `A esa hora no podemos atenderte 😅`);
    const citas = citasOf(this.flow);
    const at = localToUtc(key, minutes, s.hours.timezone);
    const changed = c.cita && c.cita.status === 'agendada' && c.cita.at > this.ctx.now;
    c.cita = { at, status: 'agendada', createdAt: this.ctx.now, ...(kind === 'videollamada' ? { kind } : {}) };
    const tpl = kind === 'videollamada' ? citas.messages.confirmVideoCall : citas.messages.confirm;
    const address = citas.address.trim();
    this.say(
      tpl
        .replace(/\{nombre\}/g, c.bot.nameGiven ? c.name.split(' ')[0] : '')
        .replace(/\{fecha\}/g, dayLong(key))
        .replace(/\{hora\}/g, timeLabel(minutes))
        .replace(/\{dia\}/g, dayLong(key))
        .replace(/\{direccion\}/g, address ? ` 📍 ${address}.` : '')
        .replace(/, !/g, '!')
        .replace(/\s+([.,!])/g, '$1'),
    );
    const what = kind === 'videollamada' ? 'Videollamada' : 'Cita en la tienda';
    const when = citaLabel(at, s.hours.timezone);
    this.notes.push(`📅 ${changed ? 'Cambió su' : 'Agendó'} ${what.toLowerCase()}: ${when}`);
    this.scoreDelta += 20;
    this.setIntent('compra', `${what}: ${when}`);
    // Lo atiende un asesor: queda asignado, el bot en pausa y la tarea a la hora de la cita.
    this.moveStage('asesor');
    const wasTracking = this.tracking;
    c.bot.citaDia = undefined;
    c.bot.citaKind = undefined;
    c.bot.citaFrom = undefined;
    c.bot.pendingHandoff = null;
    c.bot.awaitingSince = undefined;
    if (wasTracking) {
      c.botActive = false;
      c.bot.nodeId = 'handoff';
    }
    const advisors = s.advisors.filter((a) => a.active);
    if (!c.assignedTo && advisors.length) c.assignedTo = advisors[Math.abs(hash(c.id)) % advisors.length].id;
    c.summary = buildSummary(c, this.ctx.products);
    this.tasks.push({
      conversationId: c.id,
      title: `${what}: ${c.name}`,
      detail: `${when}. ${c.summary}`,
      dueAt: at,
      done: false,
      priority: 'alta',
      assignedTo: c.assignedTo ?? null,
    });
  }

  /** "No puedo ir": video corto, videollamada o entrega a domicilio. */
  private offerAlternatives(): void {
    const citas = citasOf(this.flow);
    this.replies.push({
      type: 'buttons',
      text: this.fill(citas.messages.alternatives),
      buttons: [
        { id: CITA_BTN.video, title: '🎬 Ver video' },
        { id: CITA_BTN.videoCall, title: '📹 Videollamada' },
        { id: CITA_BTN.delivery, title: '🚚 A domicilio' },
      ],
    });
    if (this.tracking) {
      // Ya no está eligiendo día: vuelve a donde iba y espera que toque una opción.
      if (this.conv.bot.nodeId === CITA_DAY_NODE || this.conv.bot.nodeId === CITA_TIME_NODE) this.conv.bot.nodeId = this.conv.bot.citaFrom ?? this.conv.bot.nodeId;
      this.conv.bot.awaitingSince = this.ctx.now;
    }
  }

  /** Productos de los que habla el cliente: el pedido, o lo último que vio. */
  private productsOfInterest(): Product[] {
    const c = this.conv;
    const ids = c.cart?.length ? c.cart.map((i) => i.productId) : c.bot.lastProductIds;
    return [...new Set(ids)].map((id) => this.ctx.products.find((p) => p.id === id)).filter((p): p is Product => !!p);
  }

  private sendVideo(): void {
    const withVideo = this.productsOfInterest().filter((p) => p.videoUrl).slice(0, 3);
    if (withVideo.length) {
      for (const p of withVideo) this.replies.push({ type: 'video', videoUrl: p.videoUrl!, text: `🎬 ${p.name}` });
      this.say('¿Qué te pareció? 😊 Si quieres verlo en vivo, también podemos hacer una videollamada.');
      this.setIntent('producto', 'Pidió video del equipo', withVideo.map((p) => p.id));
      this.scoreDelta += 10;
      if (this.tracking) this.conv.bot.awaitingSince = this.ctx.now;
      return;
    }
    // Sin video en el catálogo: una asesora lo graba y se lo envía.
    this.say(citasOf(this.flow).messages.videoLater);
    this.noCitaOffer = true;
    this.quietHandoff('Pide un video corto del equipo', 'Enviar video del equipo a');
  }

  private delivery(): void {
    const c = this.conv;
    this.say(citasOf(this.flow).messages.delivery);
    if (!c.tags.includes('domicilio')) c.tags.push('domicilio');
    this.scoreDelta += 15;
    this.noCitaOffer = true;
    this.quietHandoff('Quiere entrega a domicilio', 'Coordinar entrega a domicilio de');
  }

  /** Pasa al asesor sin otro mensaje (el bot ya le dijo qué sigue al cliente). */
  private quietHandoff(reason: string, taskTitle: string): void {
    const c = this.conv;
    const s = this.ctx.settings;
    const open = isOpen(s, this.ctx.now);
    if (!open) this.say(s.hours.outOfHoursMessage);
    this.setIntent('compra', reason);
    this.moveStage('asesor');
    c.bot.pendingHandoff = null;
    c.bot.awaitingSince = undefined;
    if (this.tracking) {
      c.botActive = false;
      c.bot.nodeId = 'handoff';
    }
    const advisors = s.advisors.filter((a) => a.active);
    if (!c.assignedTo && advisors.length) c.assignedTo = advisors[Math.abs(hash(c.id)) % advisors.length].id;
    c.summary = buildSummary(c, this.ctx.products);
    this.notes.push(`🤝 Traspaso al asesor: ${reason}`);
    this.tasks.push({
      conversationId: c.id,
      title: `${taskTitle} ${c.name}`,
      detail: `${reason}. ${c.summary}`,
      dueAt: open ? this.ctx.now : nextOpening(s, this.ctx.now),
      done: false,
      priority: c.priority,
      assignedTo: c.assignedTo ?? null,
    });
  }
}

/** Traspasos que no son venta: mensaje por defecto (editable en el flujo) y título de la tarea. */
const SERVICE_HANDOFF = {
  soporte: { key: 'handoffSupport', task: 'Atender garantía/soporte de', text: 'Entiendo, lamento el inconveniente 🙏. Una asesora de servicio al cliente te escribe para ayudarte con tu caso. Si puedes, envíanos una foto o video del equipo y tu número de factura.' },
  pago: { key: 'handoffPayment', task: 'Verificar pago de', text: '¡Gracias! 🙌 Una asesora verifica tu pago y te confirma el despacho.' },
  humano: { key: 'handoffHuman', task: 'Contactar a', text: 'Claro 😊, ya le aviso a una asesora para que te escriba.' },
} as const;
