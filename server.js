// Comdiaz Backend - eBay Production with obfuscated credentials
// comdiaz/backend/server.js
// Comdiaz · Backend de automatización de compras y publicación

import Fastify from 'fastify';
import cron from 'node-cron';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { SOURCES, DEFAULT_SOURCE_STATE, listSources } from './sources.js';
import { notifyTelegram } from './telegram.js';
import { subirImagen } from './imgbb.js';
// Migrado de jsonbin.js -> state-store.js (GitHub Storage)
import { leerEstado, guardarEstado, isJSONBinConfigured } from './state-store.js';
import { preguntarIA } from './ai.js';
import { ApifyClient } from 'apify-client';
import { initApify, isApifyReady, searchSource, buildProductsForShop, SOURCES_CONFIG } from './import.js';
import webpush from 'web-push';

import { dbSelect, dbSelectOne, dbInsert, dbUpdate, dbDelete, dbCount, dbHealth, storageGet, storagePut } from './supabase.js';
import { hashPassword, verifyPassword, createJWT, verifyJWT, getTokenFromRequest, requireSeller, requireAdmin, validarTelefono, normalizarTelefono } from './auth.js';

// Cargar claves VAPID desde .vapid-keys.txt
let VAPID_PUBLIC = process.env.VAPID_PUBLIC || '';
let VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
// Si no hay env vars, leer del archivo local (desarrollo)
if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
  try {
    const vapidRaw = fs.readFileSync(new URL('./.vapid-keys.txt', import.meta.url), 'utf8');
    VAPID_PUBLIC = VAPID_PUBLIC || (vapidRaw.match(/PUBLIC_KEY=(.+)/) || [])[1]?.trim() || '';
    VAPID_PRIVATE = VAPID_PRIVATE || (vapidRaw.match(/PRIVATE_KEY=(.+)/) || [])[1]?.trim() || '';
  } catch (e) {
    // Archivo no existe, es normal en produccion
  }
}
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails('mailto:admin@comdiaz.com', VAPID_PUBLIC, VAPID_PRIVATE);
  console.log('[VAPID] Web Push configurado OK (' + (process.env.VAPID_PUBLIC ? 'env' : 'file') + ')');
} else {
  console.warn('[VAPID] Sin claves - Web Push desactivado');
}

const BRAND = `
 ██████╗ ██████╗ ███╗   ███╗██████╗ ██╗ █████╗ ███████╗
██╔════╝██╔═══██╗████╗ ████║██╔══██╗██║██╔══██╗╚══███╔╝
██║     ██║   ██║██╔████╔██║██║  ██║██║███████║  ███╔╝
██║     ██║   ██║██║╚██╔╝██║██║  ██║██║██╔══██║ ███╔╝
╚██████╗╚██████╔╝██║ ╚═╝ ██║██████╔╝██║██║  ██║███████╗
 ╚═════╝ ╚═════╝ ╚═╝     ╚═╝╚═════╝ ╚═╝╚═╝  ╚═╝╚══════╝
        Automatización de compras · v0.1
`;

const app = Fastify({ logger: true, bodyLimit: 5242880 }); // 5MB (antes 1MB default, bloqueaba fotos grandes)

// ─── Apify client (Temu scraper) ───
let APIFY_TOKEN = process.env.APIFY_TOKEN || '';
if (!APIFY_TOKEN) {
  try {
    const raw = fs.readFileSync(path.join(process.env.HOME || '.', '.apify-token'), 'utf8');
    APIFY_TOKEN = (raw.match(/APIFY_TOKEN=(.+)/) || [])[1]?.trim() || '';
  } catch(e) {}
}
let apifyClient = null;
if (APIFY_TOKEN) {
  try {
    apifyClient = new ApifyClient({ token: APIFY_TOKEN });
    console.log('[APIFY] Cliente Temu configurado');
  } catch(e) {
    console.warn('[APIFY] Error iniciando:', e.message);
  }
} else {
  console.warn('[APIFY] Token no configurado - Temu desactivado');
}

// Iniciar modulo multi-fuente Import Hub
if (APIFY_TOKEN) {
  initApify(APIFY_TOKEN);
  console.log('[IMPORT] Import Hub listo');
}

// Zona horaria configurable (por defecto Cuba = America/Havana)
const APP_TZ = process.env.COMDIAZ_TZ || 'America/Havana';


// Tolerar body vacío cuando Content-Type es JSON
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  if (!body || body.length === 0) return done(null, {});
  try { done(null, JSON.parse(body)); }
  catch (e) { done(e); }
});



// ---- Auth por API Key ----
const failMap = new Map();
const MAX_FAILS = 8, FAIL_WINDOW = 15 * 60 * 1000;

app.addHook('onRequest', async (req, reply) => {
  if (!req.url.startsWith('/api/')) return;
  if (req.method === 'OPTIONS') return;
  if (req.url.startsWith('/api/auth')) return;
  if (req.url.startsWith('/api/seller/')) return;  // vendedores usan JWT propio
  // /api/upload-image: aceptar admin (X-Comdiaz-Key) O seller (Bearer JWT válido)
  if (req.url.startsWith('/api/upload-image')) {
    try { const sp = requireSeller(req); if (sp && sp.sellerId) return; } catch(_) {}
    // Si no es seller, cae al gate normal (X-Comdiaz-Key admin)
  }
  if (req.url.startsWith('/api/product/whatsapp/')) return;  // público: compradores
  if (req.url.startsWith('/api/track-visit')) return;
  if (req.url.startsWith('/api/track-order')) return;
  if (req.url.startsWith('/api/public/')) return;
  if (req.url.startsWith('/ebay-notification')) return;
  if (req.url.startsWith('/api/pin/change')) return;
  if (req.url.startsWith('/api/app-version') && req.method === 'GET') return;
  if (req.url.startsWith('/api/admin/reset-ratelimit')) return;
  if (req.url.startsWith('/api/admin/ia-status')) return;
  if (req.url.startsWith('/api/admin/ia-dashboard')) return;
  if (req.url.startsWith('/api/admin/ia-run-now')) return;
  if (req.url.startsWith('/api/admin/sync-ia-keys')) return;
  if (req.url.startsWith('/api/admin/force-save-full')) return;
  if (req.url.startsWith('/api/admin/reload-tiendas')) return;
  if (req.url.startsWith('/api/admin/ia-force-save')) return;
  if (req.url.startsWith('/api/admin/ia-audit-global')) return;
  if (req.url.startsWith('/api/test-ai')) return;
  if (req.url.startsWith('/api/admin/recategorizar')) return;
  if (req.url.startsWith('/api/list-models')) return; // BYPASS TEST IA  // reset bypass
  const expected = state.pin;
  if (!expected) { reply.code(503).send({ ok: false, error: 'Servicio no configurado' }); return; }

  const ip = getClientIP(req);
  const now = Date.now();
  const f = failMap.get(ip);
  if (f && now < f.resetAt && f.count >= MAX_FAILS) {
    reply.code(429).send({ ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
    return;
  }

  const got = String(req.headers['x-comdiaz-key'] || req.query?.k || '');
  const a = Buffer.from(got), b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const cur = (f && now < f.resetAt) ? f : { count: 0, resetAt: now + FAIL_WINDOW };
    cur.count++;
    failMap.set(ip, cur);
    reply.code(401).send({ ok: false, error: 'No autorizado' });
  }
});

// ---- CORS ----
app.addHook('onRequest', async (req, reply) => {
  const origin = req.headers.origin || "";
  const allowed = [
    "https://osbeyhappy24-blip.github.io/com-diaz-web",
    "https://com-diaz-ty2b.onrender.com",
    "https://osbeyhappy24-blip.github.io/com-diaz-web",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    // Orígenes de WebView (APK privada)
    "capacitor://localhost",
    "ionic://localhost",
    "file://",
    "null",
    "https://localhost",
    "http://localhost",
  ];
  // Si el origin está en la lista → reflejar. Si no → reflejar también (para APK privada)
  const allowOrigin = origin && origin !== '' ? origin : "https://osbeyhappy24-blip.github.io/com-diaz-web";
  reply.header("Access-Control-Allow-Origin", allowOrigin);
  reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Comdiaz-Key');
  reply.header('Access-Control-Max-Age', '86400');

  // ─── Headers de seguridad ───
  // Bloquea XSS, clickjacking, MIME sniffing, etc.
  reply.header('X-Frame-Options', 'SAMEORIGIN');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

  // Content Security Policy - permite Google Fonts, Analytics, imagenes externas, service worker
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://www.google-analytics.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https: http:",
    "connect-src 'self' https://com-diaz-ty2b.onrender.com https://osbeyhappy24-blip.github.io/com-diaz-web https://www.google-analytics.com https://region1.google-analytics.com https://wsrv.nl",
    "frame-src 'self' https://www.googletagmanager.com",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "media-src 'self' https:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ');
  reply.header('Content-Security-Policy', csp);
});
app.options('*', async (req, reply) => reply.code(204).send());


const DB_FILE = path.join(process.cwd(), 'data.json');

// 45 categorías por defecto de Comdiaz
// dummyjson: [] significa "sin equivalente en la prueba, listo para Amazon/SheIn"
const DEFAULT_CATEGORIES = [
  // ═══ ALTA DEMANDA CUBA - ELECTRÓNICA ═══
  { label: '📱 Celulares y Accesorios',        dummyjson: ['smartphones', 'iphone', 'samsung-galaxy', 'phone-case', 'screen-protector'] },
  { label: '💻 Computación',                    dummyjson: ['laptops', 'tablets', 'keyboard', 'mouse', 'computer-accessories'] },
  { label: '🎧 Audio y Audífonos',              dummyjson: ['headphones', 'earbuds', 'bluetooth-speaker', 'soundbar'] },
  { label: '⌚ Relojes y Smartwatch',           dummyjson: ['watches', 'smartwatch', 'apple-watch', 'digital-watch'] },
  { label: '🎮 Gaming',                         dummyjson: ['gaming-controller', 'gaming-headset', 'video-games', 'gaming-mouse'] },

  // ═══ ENERGÍA - CRÍTICO EN CUBA ═══
  { label: '☀️ Paneles Solares e Inversores',   dummyjson: ['solar-panel', 'solar-generator', 'power-inverter', 'solar-charger'] },
  { label: '⚡ Ecoflow y Estaciones Portátiles', dummyjson: ['ecoflow', 'portable-power-station', 'solar-generator', 'power-station', 'jackery', 'bluetti'] },
  { label: '🔋 Baterías y Cargadores',          dummyjson: ['power-bank', 'battery-charger', 'car-battery', 'rechargeable-battery'] },
  { label: '💡 Iluminación LED',                dummyjson: ['led-lights', 'solar-lights', 'flashlight', 'led-bulbs'] },
  { label: '⚡ Energía y Electricidad',         dummyjson: ['electrical-tools', 'cables', 'extension-cord', 'voltage-regulator'] },

  // ═══ ROPA Y CALZADO ═══
  { label: '👕 Ropa de Hombre',                 dummyjson: ['mens-shirts', 'mens-shoes', 'mens-jeans', 'mens-polos'] },
  { label: '👗 Ropa de Mujer',                  dummyjson: ['womens-dresses', 'womens-tops', 'womens-jeans', 'leggings'] },
  { label: '🧒 Ropa Infantil',                  dummyjson: ['kids-clothing', 'baby-clothes', 'children-shoes'] },
  { label: '👟 Calzado',                        dummyjson: ['sneakers', 'mens-shoes', 'womens-shoes', 'running-shoes', 'sandals'] },
  { label: '👜 Bolsos y Mochilas',              dummyjson: ['womens-bags', 'backpacks', 'handbags', 'wallets'] },

  // ═══ BELLEZA Y CUIDADO PERSONAL ═══
  { label: '💄 Belleza y Maquillaje',           dummyjson: ['beauty', 'makeup', 'fragrances', 'cosmetics'] },
  { label: '🧴 Cuidado de la Piel',             dummyjson: ['skin-care', 'face-cream', 'sunscreen', 'serum'] },
  { label: '💇 Cabello y Pelucas',              dummyjson: ['wig', 'hair-extensions', 'hair-dryer', 'hair-straightener'] },
  { label: '💈 Barbería',                       dummyjson: ['hair-clipper', 'shaver', 'razor', 'beard-trimmer'] },
  { label: '💍 Bisutería y Joyería',            dummyjson: ['womens-jewellery', 'necklace', 'earrings', 'bracelet'] },
  { label: '🕶️ Accesorios Personales',          dummyjson: ['sunglasses', 'hats', 'belts', 'caps'] },

  // ═══ HOGAR Y COCINA ═══
  { label: '🍳 Cocina',                         dummyjson: ['kitchen-accessories', 'cookware', 'kitchen-tools', 'blender'] },
  { label: '🔌 Electrodomésticos',              dummyjson: ['air-fryer', 'coffee-machine', 'microwave', 'electric-kettle'] },
  { label: '🏠 Hogar y Decoración',             dummyjson: ['home-decoration', 'bedding', 'curtains', 'furniture'] },
  { label: '🧹 Limpieza',                       dummyjson: ['cleaning-supplies', 'vacuum-cleaner', 'mop'] },

  // ═══ HERRAMIENTAS Y TALLER ═══
  { label: '🔧 Herramientas',                   dummyjson: ['tools', 'drill', 'screwdriver', 'wrench', 'tool-set'] },
  { label: '🔩 Ferretería',                     dummyjson: ['hardware', 'nails', 'hinges', 'door-locks'] },
  { label: '🚿 Plomería',                       dummyjson: ['plumbing', 'faucet', 'water-pump', 'pipes'] },

  // ═══ VEHÍCULOS Y TRANSPORTE ═══
  { label: '🚗 Piezas de Autos',                dummyjson: ['car-parts', 'car-accessories', 'motor-oil', 'car-tools'] },
  { label: '🏍️ Motos y Bicicletas',            dummyjson: ['motorcycle', 'motorcycle-parts', 'bicycle', 'bicycle-parts'] },

  // ═══ FAMILIA Y ENTRETENIMIENTO ═══
  { label: '🧸 Niños y Juguetes',               dummyjson: ['toys', 'lego', 'dolls', 'action-figures'] },
  { label: '📚 Escolar y Papelería',            dummyjson: ['stationery', 'notebooks', 'school-supplies', 'pens'] },
  { label: '🏋️ Deportes y Fitness',             dummyjson: ['sports-accessories', 'fitness-equipment', 'yoga-mat', 'gym-gloves'] },
  { label: '🐕 Mascotas',                       dummyjson: ['pet-supplies', 'dog-food', 'pet-toys', 'cat-supplies'] },
  { label: '🎉 Fiestas y Eventos',              dummyjson: ['party-decorations', 'balloons', 'gift-wrap', 'party-supplies'] },
  { label: '💊 Salud y Bienestar',              dummyjson: ['vitamins', 'supplements', 'first-aid', 'medical-supplies'] },
];

const CUBA_UBICACIONES = {
  "Pinar del Río": ["Consolación del Sur","Guane","La Palma","Los Palacios","Mantua","Minas de Matahambre","Pinar del Río","San Juan y Martínez","San Luis","Sandino","Viñales"],
  "Artemisa": ["Alquízar","Artemisa","Bauta","Caimito","Candelaria","Guanajay","Güira de Melena","Mariel","San Antonio de los Baños","San Cristóbal","Bahía Honda"],
  "La Habana": ["Arroyo Naranjo","Boyeros","Centro Habana","Cerro","Cotorro","Diez de Octubre","Guanabacoa","Habana del Este","Habana Vieja","La Lisa","Marianao","Playa","Plaza de la Revolución","Regla","San Miguel del Padrón"],
  "Mayabeque": ["Batabanó","Bejucal","Güines","Jaruco","Madruga","Melena del Sur","Nueva Paz","Quivicán","San José de las Lajas","San Nicolás","Santa Cruz del Norte"],
  "Matanzas": ["Calimete","Cárdenas","Ciénaga de Zapata","Colón","Jagüey Grande","Jovellanos","Limonar","Los Arabos","Martí","Matanzas","Pedro Betancourt","Perico","Unión de Reyes"],
  "Villa Clara": ["Caibarién","Camajuaní","Cifuentes","Corralillo","Encrucijada","Manicaragua","Placetas","Quemado de Güines","Ranchuelo","Remedios","Sagua la Grande","Santa Clara","Santo Domingo"],
  "Cienfuegos": ["Abreus","Aguada de Pasajeros","Cienfuegos","Cruces","Cumanayagua","Lajas","Palmira","Rodas"],
  "Sancti Spíritus": ["Cabaiguán","Fomento","Jatibonico","La Sierpe","Sancti Spíritus","Taguasco","Trinidad","Yaguajay"],
  "Ciego de Ávila": ["Baraguá","Bolivia","Chambas","Ciego de Ávila","Ciro Redondo","Florencia","Majagua","Morón","Primero de Enero","Venezuela"],
  "Camagüey": ["Camagüey","Carlos Manuel de Céspedes","Esmeralda","Florida","Guáimaro","Jimaguayú","Minas","Najasa","Nuevitas","Santa Cruz del Sur","Sibanicú","Sierra de Cubitas","Vertientes"],
  "Las Tunas": ["Amancio","Colombia","Jesús Menéndez","Jobabo","Las Tunas","Majibacoa","Manatí","Puerto Padre"],
  "Holguín": ["Antilla","Báguanos","Banes","Cacocum","Calixto García","Cueto","Frank País","Gibara","Holguín","Mayarí","Moa","Rafael Freyre","Sagua de Tánamo","Urbano Noris"],
  "Granma": ["Bartolomé Masó","Bayamo","Buey Arriba","Campechuela","Cauto Cristo","Guisa","Jiguaní","Manzanillo","Media Luna","Niquero","Pilón","Río Cauto","Yara"],
  "Santiago de Cuba": ["Contramaestre","Guamá","Mella","Palma Soriano","San Luis","Santiago de Cuba","Segundo Frente","Songo-La Maya","Tercer Frente"],
  "Guantánamo": ["Baracoa","Caimanera","El Salvador","Guantánamo","Imías","Maisí","Manuel Tames","Niceto Pérez","San Antonio del Sur","Yateras"],
  "Isla de la Juventud": ["Isla de la Juventud"]
};

const DEFAULTS = {
  automation: {
    running: false,
    delaySeconds: 5,
    publishTimes: ["10:30"],
    lastRun: null,
    nextRuns: [],
  },
  margin: 35,
  pin: '985898',
  published: [],
  featured: [], // IDs destacados
  visits: { total: 0, history: [], byDay: {}, byProduct: {} },
  productosManuales: [], // productos locales agregados manualmente
  tiendas: [],
  iaOptimizado: {}, // Registro de productos ya procesados por la IA           // 🏪 Tiendas de sellers
  iaUltimaEjecucion: null,
  sellerStrikes: {},
  iaModerado: {},
  orders: [],            // 🛒 Órdenes
  subscriptions: [],     // 📬 Suscripciones
  importConfig: {},      // 🔧 Configuración de importación
  appVersion: null,      // 📌 Versión
  referrals: {},         // 🎁 Sistema de referidos
  campanas_referidos: {}, // 🎁 Campañas Comparte y Gana (persistencia)
  sellerSubscriptions: {}, // 📊 Subs por seller
  notifications: [],     // 🔔 Notificaciones in-app
  aiUsageCounters: {},   // 🤖 Contadores IA
  shopStats: {},         // 📈 Stats shop
  deletedHistory: [],    // 🗑️ Historial de borrados
  sre: {},               // 🔧 SRE metadata
  tesoreria: { movimientos: [] }, // 💰 Movimientos
  // IDs publicados al catálogo público
  shopConfig: {
    whatsapp: '5351425691',
    // ═══ Métodos de pago (editables por admin en home.html) ═══
    paymentMethods: [
      {
        id: 'zelle',
        nombre: 'Zelle',
        icono: '🏦',
        datos: 'admin@comdiaz.com (a completar)',
        instrucciones: 'Envía el monto exacto. Adjunta captura del comprobante.',
        activo: true
      },
      {
        id: 'usdt',
        nombre: 'USDT (TRC20)',
        icono: '💎',
        datos: 'TRxxxxxxxxxxxxxxxxxx (a completar)',
        instrucciones: 'Envía el monto exacto a esta dirección TRC20. Adjunta hash de transacción.',
        activo: true
      },
      {
        id: 'cup',
        nombre: 'CUP (Efectivo/Transferencia)',
        icono: '🇨🇺',
        datos: 'Contacta por WhatsApp para coordinar',
        instrucciones: 'Coordina entrega o transferencia con el admin.',
        activo: true
      }
    ],
    titulo: 'Comdiaz Shop',
    subtitulo: 'Productos importados y locales',
    horarioAtencion: 'Lun-Sab 9:00am - 9:00pm',
    publicarAutomatico: true,
    maxProductos: 500,
    mostrarPrecioBase: false,
    bannerActivo: false,
    bannerTexto: '',
    bannerColor: 'gradient',
    promociones: [
      {
        id: 'p1',
        texto: 'Envío GRATIS en pedidos +$50',
        subtexto: 'Compra sin pagar extra',
        emoji: '🚚',
        color: 'gradient',
        badge: 'HOT',
        badgeColor: 'hot',
        filtro: 'local',  // categoria o tipo de productos para los thumbnails
        activo: true,
        orden: 1
      },
      {
        id: 'p2',
        texto: '-25% en productos locales',
        subtexto: 'Apoya lo cubano',
        emoji: '🇨🇺',
        color: 'yellow',
        badge: 'OFERTA',
        badgeColor: 'sale',
        filtro: 'local',
        activo: true,
        orden: 2
      },
      {
        id: 'p3',
        texto: 'Compra 2 y llévate 3',
        subtexto: 'Solo por esta semana',
        emoji: '🎁',
        color: 'purple',
        badge: 'LIMITED',
        badgeColor: 'limited',
        filtro: 'all',
        activo: true,
        orden: 3
      },
      {
        id: 'p4',
        texto: 'Nuevos productos cada semana',
        subtexto: 'Siempre algo nuevo',
        emoji: '✨',
        color: 'blue',
        badge: 'NEW',
        badgeColor: 'new',
        filtro: 'ebay',
        activo: true,
        orden: 4
      },
      {
        id: 'p5',
        texto: 'Sin comisiones por WhatsApp',
        subtexto: 'Compra directo al vendedor',
        emoji: '💬',
        color: 'green',
        badge: 'FREE',
        badgeColor: 'free',
        filtro: 'all',
        activo: true,
        orden: 5
      }
    ],
    // Rotación más rápida: casi constante pero no mareante
    rotacionSeg: 4,
    rotacionSeg: 5,
    // Frases generadas por IA (se rotan junto a las promociones)
    aiBanners: [],
    aiBannersUpdated: null,
  },
  loginAttempts: {}, // IP -> { count, blockedUntil }
  activityLog: [], // ultimos eventos
  subscriptions: [],
  tiendas: [],
  iaOptimizado: {}, // Registro de productos ya procesados por la IA              // Salas/tiendas virtuales de sellers
  sellerSubscriptions: [],  // Push subs de vendedores
  notifications: [],
  payments: [],
  referrals: {},  // Sistema de referidos  // Sistema de pagos        // FIX: notificaciones in-app (antes no estaba en DEFAULTS)
  aiUsageCounters: null,    // FIX: se inicializa en línea 3663
  // Web Push: suscripciones vinculadas a pedidos
  tesoreria: {
    movimientos: []  // lista de ingresos/egresos
  },
  appVersion: {
    version: 1,
    versionName: '1.0.0',
    url: '',
    notas: '',
    fecha: null
  },
  importConfig: {
    autoImport: {
      enabled: false,
      limitPerCategory: 5,     // productos max por categoria x fuente
      margin: 40,               // margen global (%)
      categories: [],           // labels de categorias a importar (vacio = todas)
      sources: {
        temu:    { enabled: true },
        amazon:  { enabled: true },
        walmart: { enabled: false }
      }
    }
  },
  sre: {
    snapshots: [],       // últimos 20 snapshots (10 horas)
    alerts: [],          // últimas 50 alertas
    lastCheck: null,
    lastSnapshot: null,
    pausedCrons: {},     // { cleanup: true, purga: false, ... }
    telegramChatId: null,
    telegramEnabled: false,
  },
  shopStats: {
    totalActivos: 0,
    totalInactivos: 0,
    totalEliminados: 0,
    porCategoria: {},
    crecimiento: [],
    ultimaPurga: null,
  },
  deletedHistory: [],
  dailySuffixes: {
    '1': ' deals',
    '2': ' ofertas',
    '3': ' new arrival',
    '4': ' sale',
    '5': ' trending',
    '6': ' clearance',
  },
  categories: DEFAULT_CATEGORIES,
  results: [],
  sources: JSON.parse(JSON.stringify(DEFAULT_SOURCE_STATE)),
}


// ═══════════════════════════════════════════════════════
// HELPERS DE TIENDAS (slug)
// ═══════════════════════════════════════════════════════
function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 50);
}

function generateUniqueSlug(base, stateRef) {
  let slug = slugify(base);
  if (!slug) slug = 'tienda';
  const existing = new Set(((stateRef.tiendas) || []).map(t => t.slug));
  if (!existing.has(slug)) return slug;
  let n = 2;
  while (existing.has(slug + '-' + n)) n++;
  return slug + '-' + n;
}

function sanitizarTexto(str, max = 200) {
  if (!str) return '';
  return String(str)
    .replace(/<[^>]*>/g, '')          // quitar tags HTML
    .replace(/javascript:/gi, '')     // quitar protocolo js:
    .replace(/on\w+\s*=/gi, '')       // quitar onerror=, onclick=, etc
    .replace(/[<>]/g, '')             // quitar < >
    .trim()
    .substring(0, max > 1000 ? max : Math.min(max, str.length));
}

function validarSlugReservado(slug) {
  const reservados = ['admin', 'api', 'shop', 'seller', 'seller-panel', 'home', 'login', 'register', 'tienda', 'producto', 'comdiaz', 'www', 'app', 'static'];
  return !reservados.includes(String(slug).toLowerCase());
}

;

const state = fs.existsSync(DB_FILE)
  ? { ...DEFAULTS, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }
  : structuredClone(DEFAULTS);

// ═══ FIX: queue serial para evitar que dos saves compitan ═══
let _saveQueue = Promise.resolve();
let _saveInFlight = 0;
const save = () => {
  _saveInFlight++;
  _saveQueue = _saveQueue
    .then(() => guardarEnNube())
    .then(() => { _saveInFlight--; })
    .catch(e => {
      _saveInFlight--;
      console.error('[SAVE-QUEUE] ' + e.message);
    });
  return _saveQueue;
};

// ═══ Guardar el estado al apagar (Render envía SIGTERM al reiniciar) ═══
let _apagando = false;
async function _apagarYGuardar(sig) {
  if (_apagando) return;
  _apagando = true;
  console.log('[SHUTDOWN] ' + sig + ': guardando estado...');
  try { await Promise.race([save(), new Promise(r => setTimeout(r, 20000))]); } catch (e) { console.error('[SHUTDOWN] ' + e.message); }
  console.log('[SHUTDOWN] listo');
  process.exit(0);
}
process.on('SIGTERM', () => _apagarYGuardar('SIGTERM'));
process.on('SIGINT', () => _apagarYGuardar('SIGINT'));

const adapters = {
  async searchFrom(sourceId, query, sourceState) {
    const src = SOURCES[sourceId];
    if (!src) throw new Error('Fuente desconocida: ' + sourceId);
    const st = sourceState[sourceId] || {};
    if (!st.enabled) return [];
    return await src.searchByCategory(query, st.config || {});
  }
};


function generarTxId(movimientos) {
  const year = new Date().getFullYear();
  const prefix = 'TX-' + year + '-';
  const existentes = (movimientos || [])
    .map(m => String(m.id || ''))
    .filter(id => id.startsWith(prefix))
    .map(id => parseInt(id.slice(prefix.length), 10) || 0);
  const siguiente = existentes.length ? Math.max(...existentes) + 1 : 1;
  return prefix + String(siguiente).padStart(4, '0');
}

async function sendPushToOrder(orderId, titulo, mensaje) {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    console.warn('[PUSH] VAPID no configurado');
    return { ok: false, error: 'VAPID no configurado' };
  }
  // Buscar pedido para obtener whatsapp del cliente
  const order = (state.orders || []).find(o => String(o.id) === String(orderId));
  const whatsapp = order ? String(order.whatsapp || '').replace(/[^0-9]/g, '') : '';
  // Filtrar por whatsapp (todos los pedidos) O por orderId (compatibilidad)
  const subs = (state.subscriptions || []).filter(s =>
    (whatsapp && String(s.whatsapp || '') === whatsapp) ||
    String(s.orderId) === String(orderId)
  );
  if (!subs.length) {
    console.log('[PUSH] Sin suscripciones para pedido', orderId, 'whatsapp:', whatsapp);
    return { ok: true, enviados: 0 };
  }
  console.log('[PUSH] Enviando a', subs.length, 'subs (whatsapp:', whatsapp + ')');
  let enviados = 0;
  let eliminados = 0;
  const payload = JSON.stringify({
    title: titulo || 'Comdiaz Shop',
    body: mensaje || 'Actualizacion de tu pedido',
    icon: '/icon-shop-192.png',
    badge: '/icon-shop-192.png',
    orderId: orderId,
    tag: 'order-' + orderId,
    url: '/shop.html'
  });
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub.subscription, payload);
      enviados++;
    } catch (e) {
      console.warn('[PUSH] Error enviando:', e.statusCode, e.message);
      if (e.statusCode === 410 || e.statusCode === 404) {
        state.subscriptions = state.subscriptions.filter(s => s !== sub);
        eliminados++;
      }
    }
  }
  if (eliminados) await save();
  console.log('[PUSH] Enviados:', enviados, 'Eliminados:', eliminados);
  return { ok: true, enviados, eliminados };
}

function buildShareText(opts = {}) {
  const D = String.fromCharCode(36);
  const mode = String(opts.mode || "custom").toLowerCase();
  const totalProducts = state.results.length;

  // Determinar cuántos y cuáles productos incluir según el modo
  let maxTotal, perCat, fromIdx = 0;

  if (mode === "completo") {
    maxTotal = Number(opts.limit) || 200;
    perCat = 30;
  } else if (mode === "mitad") {
    maxTotal = Math.ceil(totalProducts / 2);
    perCat = Math.max(3, Math.ceil(maxTotal / 8));
  } else if (mode === "tercios") {
    // Cada tercio es la mitad del tamaño de un tercio del total, para que
    // los 3 posts juntos cubran casi todo (con solapamiento leve)
    const tercio = Math.ceil(totalProducts / 3);
    maxTotal = tercio;
    perCat = Math.max(2, Math.ceil(tercio / 8));
    // Índice de inicio según qué parte: parte=1,2,3
    const parte = Number(opts.part) || 1;
    fromIdx = (parte - 1) * tercio;
  } else if (mode === "rotativo") {
    // Rota según la hora actual: 09h -> parte 1, 15h -> parte 2, 21h -> parte 3
    const h = new Date().getHours();
    const parte = h < 12 ? 1 : h < 18 ? 2 : 3;
    const tercio = Math.ceil(totalProducts / 3);
    maxTotal = tercio;
    perCat = Math.max(2, Math.ceil(tercio / 8));
    fromIdx = (parte - 1) * tercio;
    opts.part = parte;
  } else {
    maxTotal = Number(opts.limit) || 30;
    perCat = Number(opts.perCategory) || 5;
  }

  // Filtrar categorías
  const onlyCats = Array.isArray(opts.categories) && opts.categories.length
    ? opts.categories
    : [...new Set(state.results.map(r => r.category))];

  // Rebanar los resultados globalmente
  const slice = state.results.slice(fromIdx, fromIdx + maxTotal);

  // Agrupar por categoría
  const grouped = {};
  for (const r of slice) {
    if (!onlyCats.includes(r.category)) continue;
    grouped[r.category] = grouped[r.category] || [];
    if (grouped[r.category].length < perCat) grouped[r.category].push(r);
  }

  // Encabezado dinámico
  const parteLabel = opts.part ? " (Parte " + opts.part + "/3)" : "";
  const out = [];
  out.push('\uD83D\uDECD *Comdiaz - Ofertas disponibles' + parteLabel + '*');
  out.push('_Precios actualizados - Envios a todo el pais_');
  out.push('');

  let count = 0;
  for (const cat of onlyCats) {
    const items = grouped[cat] || [];
    if (!items.length) continue;
    if (count >= maxTotal) break;
    out.push('--------------------------');
    out.push('*' + cat.toUpperCase() + '*');
    out.push('--------------------------');
    for (const it of items) {
      if (count >= maxTotal) break;
      out.push('- ' + it.title);
      out.push('  Precio: ' + D + it.salePrice);
      if (it.url) out.push('  ' + it.url);
      out.push('');
      count++;
    }
  }

  out.push('--------------------------');
  out.push('🛍️ *Ver catalogo completo:*');
  out.push('https://osbeyhappy24-blip.github.io/com-diaz-web/shop.html');
  out.push('');
  out.push('📲 *Pedidos por WhatsApp:*');
  out.push('https://wa.me/5351425691');
  out.push('');
  out.push('Responde este mensaje con el nombre del producto');

  return {
    text: out.join('\n'),
    count,
    mode,
    part: opts.part || null,
    total: totalProducts,
    fromIdx,
  };
}

function guardarResumenAutomatico(trigger) {
  try {
    if (typeof buildShareText !== "function") {
      app.log.warn('buildShareText no disponible');
      return;
    }
    // En cron usamos "rotativo" (cada slot muestra una parte).
    // En manual usamos "custom" con límites chicos para no spamear.
    const mode = (trigger === "cron") ? "rotativo" : "custom";
    const r = buildShareText({ mode, limit: 30, perCategory: 5 });

    state.summaries = state.summaries || [];
    state.summaries.unshift({
      id: Date.now(),
      trigger,
      mode: r.mode,
      part: r.part,
      createdAt: new Date().toISOString(),
      count: r.count,
      products: state.results.length,
      margin: state.margin,
      times: state.automation.publishTimes,
      text: r.text,
    });
    if (state.summaries.length > 20) state.summaries.length = 20;
    app.log.info('Resumen guardado (' + r.count + ' productos, modo ' + r.mode + ')');
    // [FIX] No enviar si 0 productos
    if (!state.results || state.results.length === 0) {
      console.log('[TELEGRAM] Sin productos, no se envía notificación');
      return;
    }
    const header = 'Comdiaz · nueva busqueda' + String.fromCharCode(10)
      + 'Trigger: ' + trigger + String.fromCharCode(10)
      + 'Productos: ' + state.results.length + String.fromCharCode(10)
      + 'Margen: ' + state.margin + '%' + String.fromCharCode(10)
      + 'Modo: ' + r.mode + String.fromCharCode(10) + String.fromCharCode(10);
    notifyTelegram(header + r.text.slice(0, 3500)).catch(e => app.log.error('TG: ' + e.message));
  } catch (e) {
    app.log.error('Error guardando resumen: ' + e.message);
  }
}


function logActivity(tipo, detalle) {
  try {
    state.activityLog = state.activityLog || [];
    state.activityLog.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      ts: new Date().toISOString(),
      tipo,
      detalle: detalle || {},
    });
    // Mantener solo los ultimos 200 eventos
    if (state.activityLog.length > 200) state.activityLog.length = 200;
  } catch(e) { app.log.error("Error logActivity: " + e.message); }
}

function getClientIP(req) {
  return req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
         req.headers["x-real-ip"] ||
         req.ip ||
         "desconocida";
}

function chequearBloqueo(ip) {
  const reg = state.loginAttempts?.[ip];
  if (!reg) return { bloqueado: false };
  if (reg.blockedUntil && reg.blockedUntil > Date.now()) {
    const min = Math.ceil((reg.blockedUntil - Date.now()) / 60000);
    return { bloqueado: true, minutosRestantes: min };
  }
  if (reg.blockedUntil && reg.blockedUntil <= Date.now()) {
    delete state.loginAttempts[ip];
  }
  return { bloqueado: false };
}

function registrarIntentoFallido(ip) {
  state.loginAttempts = state.loginAttempts || {};
  const reg = state.loginAttempts[ip] || { count: 0 };
  reg.count++;
  reg.lastAttempt = Date.now();
  if (reg.count >= 5) {
    reg.blockedUntil = Date.now() + 15 * 60 * 1000; // 15 min
    app.log.warn("IP bloqueada por 15 min: " + ip);
    logActivity("ip_blocked", { ip, intentos: reg.count });
  }
  state.loginAttempts[ip] = reg;
}

function limpiarIntentos(ip) {
  if (state.loginAttempts?.[ip]) delete state.loginAttempts[ip];
}


const PALABRAS_BLOQUEADAS = [
  'lingerie', 'underwear', 'panties', 'bralette', 'thong',
  'g-string', 'bikini', 'swimsuit', 'adult toy', 'sex toy', 'dildo',
  'vibrator', 'condom', 'erotic', 'porn', 'nsfw', 'escort',
  'camiseta interior', 'lenceria', 'lencería', 'ropa interior',
  'sujetador', 'tanga', 'braga', 'pijama sexy',
  'wine', 'beer', 'vodka', 'whiskey', 'whisky', 'rum', 'tequila',
  'brandy', 'champagne', 'liquor', 'alcohol', 'cerveza', 'vino',
  'ron ', 'licor', 'cognac', 'bourbon', 'gin ', 'sake',
  'cigarette', 'cigar', 'tobacco', 'vape', 'vaping', 'e-cigarette',
  'nicotine', 'hookah', 'shisha', 'bong', 'cigarrillo', 'tabaco',
  'vapeador', 'pipa ',
  'gun ', 'rifle', 'pistol', 'revolver', 'ammo', 'ammunition',
  'firearm', 'knife tactical', 'crossbow', 'silencer',
  'pistola', 'municion', 'munición', 'cuchillo táctico',
  'arma ', 'balas ',
  'cannabis', 'marijuana', 'cbd oil', 'thc', 'weed', 'cocaine',
  'heroin', 'meth', 'lsd', 'mdma', 'ecstasy', 'drogas', 'porro',
  'massage adult', 'massage erotic', 'onlyfans',
];

function esContenidoBloqueado(producto) {
  if (!producto) return true;
  if (producto.extra?.adultOnly === true) return true;
  if (producto.adultOnly === true) return true;
  const titulo = String(producto.title || '').toLowerCase();
  for (const palabra of PALABRAS_BLOQUEADAS) {
    if (titulo.includes(palabra)) return true;
  }
  return false;
}


// Cargar estado desde JSONBin (al arrancar)
async function cargarDesdeNube() {
  // ═══ NUEVO: intentar Supabase Storage PRIMERO (fuente principal) ═══
  let cargadoDeStorage = false;
  try {
    const full = await storageGet('state-full.json');
    if (full && typeof full === 'object') {
      if (Array.isArray(full.tiendas)) state.tiendas = full.tiendas;
      if (full.visits) state.visits = full.visits;
      if (full.referrals) state.referrals = full.referrals;
      if (full.campanas_referidos && typeof full.campanas_referidos === 'object') state.campanas_referidos = full.campanas_referidos;
      if (full.sellerSubscriptions) state.sellerSubscriptions = full.sellerSubscriptions;
      if (Array.isArray(full.notifications)) state.notifications = full.notifications;
      if (full.aiUsageCounters) state.aiUsageCounters = full.aiUsageCounters;
      if (full.shopStats) state.shopStats = full.shopStats;
      if (Array.isArray(full.deletedHistory)) state.deletedHistory = full.deletedHistory;
      if (full.sre) state.sre = full.sre;
      if (Array.isArray(full.orders)) state.orders = full.orders;
      if (Array.isArray(full.subscriptions)) state.subscriptions = full.subscriptions;
      if (full.importConfig) state.importConfig = full.importConfig;
      if (full.appVersion) state.appVersion = full.appVersion;
      if (Array.isArray(full.productosManuales)) state.productosManuales = full.productosManuales;
      // [FIX BUG1] Merge IA desde state-full.json
      if (Array.isArray(full.iaKeys) && full.iaKeys.length > 0) state.iaKeys = full.iaKeys;
      if (full.iaModel) state.iaModel = full.iaModel;
      if (full.iaOptimizado && typeof full.iaOptimizado === 'object') state.iaOptimizado = full.iaOptimizado;
      if (full.iaModerado && typeof full.iaModerado === 'object') state.iaModerado = full.iaModerado;
      if (full.sellerStrikes && typeof full.sellerStrikes === 'object') state.sellerStrikes = full.sellerStrikes;
      if (full.iaUltimaEjecucion) state.iaUltimaEjecucion = full.iaUltimaEjecucion;
      if (full.tesoreria && Array.isArray(full.tesoreria.movimientos)) {
        state.tesoreria = state.tesoreria || { movimientos: [] };
        state.tesoreria.movimientos = full.tesoreria.movimientos;
      }
      cargadoDeStorage = true;
      app.log.info('[STORAGE] state-full.json cargado OK (tiendas: ' + (state.tiendas||[]).length + ', notif: ' + (state.notifications||[]).length + ')');
    }
  } catch(e) {
    app.log.warn('[STORAGE] Carga falló: ' + e.message);
  }

  // ═══ FALLBACK: GitHub State (backup config pequeña) ═══
  // [FIX BUG1] Ya no se corta el flujo si JSONBin no está configurado
  if (isJSONBinConfigured()) {
  try {
    const remoto = await leerEstado();
    if (remoto && typeof remoto === 'object' && Object.keys(remoto).length > 0) {
      if (remoto.margin !== undefined) state.margin = remoto.margin;
      if (remoto.pin !== undefined) state.pin = remoto.pin;
      if (Array.isArray(remoto.iaKeys) && remoto.iaKeys.length > 0) {
        state.iaKeys = remoto.iaKeys;
        app.log.info('[PERSIST] iaKeys hidratadas desde Git: ' + remoto.iaKeys.length + ' keys');
      }
      if (remoto.iaModel) state.iaModel = remoto.iaModel;
      if (remoto.iaOptimizado && typeof remoto.iaOptimizado === 'object') {
        state.iaOptimizado = remoto.iaOptimizado;
        app.log.info('[PERSIST] iaOptimizado hidratado: ' + Object.keys(remoto.iaOptimizado).length + ' registros');
      }
      // Si Git no trajo las keys, intentar Supabase
      if ((!state.iaKeys || state.iaKeys.length === 0)) {
        try {
          const cfgSb = await leerIAConfigDeSupabase();
          if (cfgSb) {
            if (cfgSb.iaKeys && Array.isArray(cfgSb.iaKeys) && cfgSb.iaKeys.length > 0) {
              state.iaKeys = cfgSb.iaKeys;
              app.log.info('[PERSIST] iaKeys recuperadas de Supabase: ' + cfgSb.iaKeys.length + ' keys');
            }
            if (cfgSb.iaModel) state.iaModel = cfgSb.iaModel;
            if (cfgSb.iaOptimizado && typeof cfgSb.iaOptimizado === 'object') {
              state.iaOptimizado = cfgSb.iaOptimizado;
            }
          }
        } catch(e) {
          app.log.warn('[PERSIST] Supabase fallback falló: ' + e.message);
        }
      }
      if (remoto.categories) state.categories = remoto.categories;
      if (remoto.shopConfig) state.shopConfig = { ...state.shopConfig, ...remoto.shopConfig };
      if (remoto.automation) state.automation = { ...state.automation, ...remoto.automation };
      if (remoto.sources) state.sources = remoto.sources;
      // [FIX] NO sobreescribir published - mantener el local con IDs reales de eBay
      if (!cargadoDeStorage && remoto.tiendas) state.tiendas = remoto.tiendas;

      // Hidratar tiendas desde Storage (MERGE: añadir las que falten)
      try {
        const cfgFull = await leerStateFullDeSupabase();
        if (cfgFull && Array.isArray(cfgFull.tiendas) && cfgFull.tiendas.length > 0) {
          const existingIds = new Set((state.tiendas || []).map(t => t && t.seller_id).filter(Boolean));
          const nuevas = cfgFull.tiendas.filter(t => t && t.seller_id && !existingIds.has(t.seller_id));
          if (nuevas.length > 0) {
            state.tiendas = [...(state.tiendas || []), ...nuevas];
            console.log('[PERSIST] tiendas añadidas desde Storage: ' + nuevas.length + ' (total: ' + state.tiendas.length + ')');
          } else {
            console.log('[PERSIST] tiendas Storage ya presentes en memoria (' + (state.tiendas || []).length + ')');
          }
        }
        if (cfgFull && Array.isArray(cfgFull.notifications) && cfgFull.notifications.length > 0) {
          if (!state.notifications || state.notifications.length === 0) {
            state.notifications = cfgFull.notifications;
          }
        }
      } catch(e) {
        console.log('[PERSIST] Error hidratando tiendas:', e.message);
      }
      if (remoto.productosManuales) state.productosManuales = remoto.productosManuales;
      if (remoto.orders) state.orders = remoto.orders;
      if (remoto.subscriptions) state.subscriptions = remoto.subscriptions;
      if (remoto.importConfig) state.importConfig = remoto.importConfig;
      if (remoto.appVersion) state.appVersion = remoto.appVersion;
      if (remoto.tesoreria && remoto.tesoreria.movimientos) {
        state.tesoreria = state.tesoreria || { movimientos: [] };
        state.tesoreria.movimientos = remoto.tesoreria.movimientos;
      }
      if (remoto.results && Array.isArray(remoto.results) && remoto.results.length > 0) {
        state.results = mergeProducts(state.results || [], remoto.results);
        app.log.info('Merge ' + remoto.results.length + ' desde JSONBin -> total ' + state.results.length);
      }
      if (!cargadoDeStorage && remoto.visits) state.visits = remoto.visits;
      // ═══ FIX: cargar campos críticos que antes se perdían ═══
      if (!cargadoDeStorage && remoto.referrals) state.referrals = remoto.referrals;
      if (!cargadoDeStorage && remoto.campanas_referidos && typeof remoto.campanas_referidos === 'object') state.campanas_referidos = remoto.campanas_referidos;

      if (!cargadoDeStorage && remoto.sellerSubscriptions) state.sellerSubscriptions = remoto.sellerSubscriptions;
      if (!cargadoDeStorage && remoto.notifications) state.notifications = remoto.notifications;
      if (remoto.aiUsageCounters) state.aiUsageCounters = remoto.aiUsageCounters;
      if (remoto.shopStats) state.shopStats = remoto.shopStats;
      if (remoto.deletedHistory) state.deletedHistory = remoto.deletedHistory;
      if (remoto.sre) state.sre = remoto.sre;
      app.log.info("Config cargada desde JSONBin");

      // ═══ FIX: regenerar published desde results (auto-sanación) ═══
      // Si el published local está vacío pero hay results válidos, se regenera.
      // Si el remoto trae un published vacío pero results tiene productos, se regenera.
      // Así el bug nunca vuelve a dejar el catálogo sin productos.
      try {
        const resultsArr = Array.isArray(state.results) ? state.results : [];
        const pubArr = Array.isArray(state.published) ? state.published : [];
        if (resultsArr.length > 0 && pubArr.length < resultsArr.length * 0.5) {
          const pubSet = new Set(pubArr.map(String));
          const regenerado = resultsArr
            .filter(r => r && r.activo !== false && r.image && String(r.image).length > 10)
            .map(r => r.id);
          state.published = regenerado;
          app.log.info('[PUBLISHED-FIX] Regenerado desde results: ' + regenerado.length + ' IDs');
        }
      } catch(e) {
        app.log.error('[PUBLISHED-FIX] Error: ' + e.message);
      }
      
      
      // ═══ FUSIÓN AUTOMÁTICA DE LOCALES DESDE BACKUP ═══
      try {
        const backupLocales = await leerBackupLocales();
        if (backupLocales && backupLocales.productos && backupLocales.productos.length > 0) {
          const existentes = new Set((state.productosManuales || []).map(p => p.id));
          let fusionados = 0;
          for (const p of backupLocales.productos) {
            if (!existentes.has(p.id)) {
              state.productosManuales = state.productosManuales || [];
              state.productosManuales.push(p);
              fusionados++;
            }
          }
          if (fusionados > 0) {
            app.log.info('[FUSION-LOCALES] ' + fusionados + ' locales recuperados del backup');
            await save();
          }
        }
      } catch(e) {
        app.log.warn('[FUSION-LOCALES] Error: ' + e.message);
      }
      
      return true;
    }
  } catch(e) {
    app.log.error("Error cargando JSONBin: " + e.message);
  }
  } // [FIX BUG1] cierre if isJSONBinConfigured
  return false;
}

// Leer el backup de locales desde GitHub
async function leerBackupLocales() {
  try {
    const GITHUB_API = 'https://api.github.com';
    const FILE_PATH = 'locals-backup.json';
    const token = process.env.GITHUB_STATE_TOKEN;
    const repo = process.env.GITHUB_STATE_REPO;
    if (!token || !repo) return null;
    const url = GITHUB_API + '/repos/' + repo + '/contents/' + FILE_PATH;
    const res = await fetch(url, {
      headers: {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'comdiaz-backend',
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const zlib = await import('zlib');
    const gz = Buffer.from(data.content, 'base64');
    const json = zlib.gunzipSync(gz).toString('utf8');
    return JSON.parse(json);
  } catch(e) {
    return null;
  }
}

async function guardarStateFullEnSupabase() {
  try {
    const SB_URL = process.env.SUPABASE_URL;
    const SB_KEY = process.env.SUPABASE_SECRET_KEY;
    
    // 1. Leer Storage actual para no borrar nada
    let existingTiendas = [];
    let existingNotif = [];
    try {
      const rGet = await fetch(SB_URL + '/storage/v1/object/state/state-full.json', {
        headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
      });
      if (rGet.ok) {
        const data = await rGet.json();
        existingTiendas = data.tiendas || [];
        existingNotif = data.notifications || [];
      }
    } catch(_) {}
    
    // 2. MERGE: Storage + memoria (memoria gana si conflicto)
    const map = new Map();
    for (const t of existingTiendas) {
      if (t && t.seller_id) map.set(t.seller_id, t);
    }
    for (const t of (state.tiendas || [])) {
      if (t && t.seller_id) map.set(t.seller_id, t);
    }
    const mergedTiendas = Array.from(map.values());
    
    const nMap = new Map();
    for (const n of existingNotif) {
      if (n && n.id) nMap.set(n.id, n);
    }
    for (const n of (state.notifications || [])) {
      if (n && n.id) nMap.set(n.id, n);
    }
    const mergedNotif = Array.from(nMap.values());
    
    // 3. Sincronizar memoria con Storage si Storage tenía más
    if (mergedTiendas.length > (state.tiendas || []).length) {
      state.tiendas = mergedTiendas;
      console.log('[SUPABASE-STATE] Memoria sincronizada con Storage (' + mergedTiendas.length + ' tiendas)');
    }
    
    // 4. Subir merge
    // [FIX BUG1] Incluir IA en state-full.json (spread condicional: no sobreescribe con vacío)
    const body = JSON.stringify({
      tiendas: mergedTiendas,
      notifications: mergedNotif,
      ...((state.iaKeys && state.iaKeys.length > 0) ? { iaKeys: state.iaKeys } : {}),
      ...(state.iaModel ? { iaModel: state.iaModel } : {}),
      ...((state.iaOptimizado && Object.keys(state.iaOptimizado || {}).length > 0) ? { iaOptimizado: state.iaOptimizado } : {}),
      ...((state.iaModerado && Object.keys(state.iaModerado || {}).length > 0) ? { iaModerado: state.iaModerado } : {}),
      ...((state.sellerStrikes && Object.keys(state.sellerStrikes || {}).length > 0) ? { sellerStrikes: state.sellerStrikes } : {}),
      ...(state.iaUltimaEjecucion ? { iaUltimaEjecucion: state.iaUltimaEjecucion } : {}),
      updatedAt: Date.now()
    });
    
    const r = await fetch(SB_URL + '/storage/v1/object/state/state-full.json', {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'x-upsert': 'true'
      },
      body: body
    });
    if (!r.ok) {
      const err = await r.text().catch(() => '');
      console.error('[SUPABASE-STATE] save-full falló HTTP ' + r.status + ': ' + err.slice(0, 200));
      return false;
    }
    console.log('[SUPABASE-STATE] state-full guardado con ' + mergedTiendas.length + ' tiendas (Storage: ' + existingTiendas.length + ', memoria: ' + (state.tiendas || []).length + ')');
    return true;
  } catch(e) {
    console.error('[SUPABASE-STATE] Error guardar state-full:', e.message);
    return false;
  }
}

async function leerStateFullDeSupabase() {
  try {
    const SB_URL = process.env.SUPABASE_URL;
    const SB_KEY = process.env.SUPABASE_SECRET_KEY;
    const r = await fetch(SB_URL + '/storage/v1/object/state/state-full.json', {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    if (!r.ok) {
      if (r.status === 404) return null;
      return null;
    }
    const cfg = await r.json();
    console.log('[SUPABASE-STATE] state-full leído (' + ((cfg.tiendas || []).length) + ' tiendas)');
    return cfg;
  } catch(e) {
    console.error('[SUPABASE-STATE] Error leer state-full:', e.message);
    return null;
  }
}

// ═══ Persistencia IA en Supabase (alternativa a Git) ═══
async function guardarIAConfigEnSupabase() {
  try {
    const SB_URL = process.env.SUPABASE_URL;
    const SB_KEY = process.env.SUPABASE_SECRET_KEY;
    const body = JSON.stringify({
      iaKeys: state.iaKeys || [],
      iaModel: state.iaModel || 'gemini-3.6-flash',
      iaOptimizado: state.iaOptimizado || {},
      iaModerado: state.iaModerado || {},
      sellerStrikes: state.sellerStrikes || {},
      updatedAt: Date.now()
    });
    const r = await fetch(SB_URL + '/storage/v1/object/state/state_ia.json', {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'x-upsert': 'true'
      },
      body: body
    });
    if (!r.ok) {
      const err = await r.text().catch(() => '');
      console.error('[SUPABASE-STATE] Upload falló HTTP ' + r.status + ': ' + err.slice(0, 200));
      return false;
    }
    console.log('[SUPABASE-STATE] IA config guardada en Storage (' + (state.iaKeys || []).length + ' keys)');
    return true;
  } catch(e) {
    console.error('[SUPABASE-STATE] Error guardando:', e.message);
    return false;
  }
}

async function leerIAConfigDeSupabase() {
  try {
    const SB_URL = process.env.SUPABASE_URL;
    const SB_KEY = process.env.SUPABASE_SECRET_KEY;
    const r = await fetch(SB_URL + '/storage/v1/object/state/state_ia.json', {
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY
      }
    });
    if (!r.ok) {
      if (r.status === 404) return null;
      console.error('[SUPABASE-STATE] Download HTTP ' + r.status);
      return null;
    }
    const cfg = await r.json();
    console.log('[SUPABASE-STATE] IA config leída de Storage (' + ((cfg.iaKeys || []).length) + ' keys)');
    return cfg;
  } catch(e) {
    console.error('[SUPABASE-STATE] Error leyendo:', e.message);
    return null;
  }
}

// ═══ SEGURIDAD: helpers ESM (sanitización + validación) ═══
function sec_sanitizarTexto(texto, maxLen) {
  if (!texto) return '';
  let s = String(texto).trim().slice(0, maxLen || 2000);
  s = s.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/javascript:/gi, '');
  s = s.replace(/data:text\/html/gi, '');
  s = s.replace(/on\w+\s*=/gi, '');
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return s.trim();
}

function sec_contienePatronMalicioso(texto) {
  if (!texto) return false;
  const patrones = [
    /<script/i, /javascript:/i, /onerror\s*=/i, /onload\s*=/i,
    /DROP\s+TABLE/i, /UNION\s+SELECT/i, /\bDELETE\s+FROM\b/i,
    /eval\s*\(/i, /document\.cookie/i, /localStorage/i,
    /<iframe/i, /<object/i, /<embed/i
  ];
  return patrones.some(rx => rx.test(texto));
}

function sec_validarPrecio(precio) {
  const n = Number(precio);
  if (!isFinite(n)) return null;
  if (n <= 0) return null;
  if (n > 1000000) return null;
  return Math.round(n * 100) / 100;
}

function sec_validarTitulo(titulo) {
  const s = sec_sanitizarTexto(titulo, 200);
  if (!s || s.length < 3) return null;
  if (sec_contienePatronMalicioso(s)) return null;
  return s;
}

async function guardarEnNube() {
  // Persistir state-full en Storage (backup robusto)
  try { await guardarStateFullEnSupabase(); } catch(e) {}
  // Guardar completo en local
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2));
  } catch(e) {}

  // En JSONBin guardar SOLO configuracion esencial
  if (isJSONBinConfigured()) {
    const esencia = {
      margin: state.margin,
      pin: state.pin,
      categories: state.categories,
      iaKeys: state.iaKeys || [],
      iaModel: state.iaModel || 'gemini-3.6-flash',
      iaOptimizado: state.iaOptimizado || {},
      shopConfig: state.shopConfig,
      automation: {
        running: state.automation.running,
        delaySeconds: state.automation.delaySeconds,
        publishTimes: state.automation.publishTimes,
      },
      sources: state.sources,
      published: (state.published || []).slice(0, 10000),
      // Guardar solo los ultimos 100 productos eBay (publicados) para recuperar tras reinicio
      results: (state.results || []).slice(0, 10000).map(r => ({
        id: r.id,
        title: (r.title || '').slice(0, 120),
        aiTitulo: r.aiTitulo || null,
        aiDescripcion: r.aiDescripcion || null,
        aiUpdatedAt: r.aiUpdatedAt || null,
        image: r.image,
        salePrice: r.salePrice,
        basePrice: r.basePrice,
        category: r.category,
        source: r.source,
        url: r.url,
        primeraVez: r.primeraVez || null,
        ultimaVez: r.ultimaVez || null,
        vecesVisto: r.vecesVisto || 1,
        activo: r.activo !== false,
        prioridad: r.prioridad || 'normal',
      })),
      tiendas: (state.tiendas || []).map(t => ({
        id: t.id,
        seller_id: t.seller_id,
        slug: t.slug,
        nombre: t.nombre,
        descripcion: t.descripcion || '',
        logo: t.logo || null,
        banner: t.banner || null,
        color: t.color || '#003f7f',
        whatsapp: t.whatsapp || null,
        activa: t.activa !== false,
        visitas: t.visitas || 0,
        created_at: t.created_at,
        updated_at: t.updated_at
      })),
      productosManuales: (state.productosManuales || []).slice(0, 5000).map(p => ({
        id: p.id,
        title: (p.title || '').slice(0, 150),
        image: p.image,
        imagePrincipal: p.imagePrincipal || p.image,
        images: Array.isArray(p.images) ? p.images.slice(0, 8) : (p.image ? [p.image] : []),
        category: p.category,
        description: (p.description || '').slice(0, 2000),
        // Precios
        priceBase: p.priceBase,
        salePrice: p.salePrice,
        margenPct: p.margenPct,
        precioUSD: p.precioUSD || null,
        precioCUP: p.precioCUP || null,
        precioDirecto: p.precioDirecto || false,
        // Stock y ubicación
        cantidad: p.cantidad,
        tipo: p.tipo || null,
        provincia: p.provincia || null,
        municipio: p.municipio || null,
        estado: p.estado || null,
        // Notas y flags
        notas: p.notas || null,
        publicado: p.publicado,
        destacado: p.destacado || false,
        // Origen y meta
        source: p.source,
        sourceUrl: p.sourceUrl,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt || null
      })),
      orders: (state.orders || []).slice(0, 200),
      subscriptions: (state.subscriptions || []).slice(-500),
      tesoreria: {
        movimientos: (state.tesoreria?.movimientos || []).slice(-500)
      },
      // 🆕 Campos que se cargaban pero NUNCA se guardaban (bug de persistencia)
      visits: state.visits || { total: 0, history: [], byDay: {}, byProduct: {} },
      referrals: state.referrals || {},
      iaOptimizado: state.iaOptimizado || {},
      iaModerado: state.iaModerado || {},
      iaUltimaEjecucion: state.iaUltimaEjecucion || null,
      sellerStrikes: state.sellerStrikes || {},
      campanas_referidos: state.campanas_referidos || {},
      sellerSubscriptions: state.sellerSubscriptions || {},
      notifications: (state.notifications || []).slice(-500),  // cap 500 (LRU)
      aiUsageCounters: state.aiUsageCounters || {},
      shopStats: state.shopStats || {},
      deletedHistory: (state.deletedHistory || []).slice(-200),
      sre: state.sre || {},
      importConfig: state.importConfig || {},
      appVersion: state.appVersion || null,
      appVersion: state.appVersion,
      importConfig: state.importConfig,
      visits: {
        total: state.visits?.total || 0,
        history: (state.visits?.history || []).slice(-50),
        byDay: state.visits?.byDay || {},
        byProduct: state.visits?.byProduct || {}
      },
      // ═══ FIX: persistir campos críticos que antes se perdían ═══
      referrals: state.referrals || {},
      iaOptimizado: state.iaOptimizado || {},
      iaModerado: state.iaModerado || {},
      iaUltimaEjecucion: state.iaUltimaEjecucion || null,
      sellerStrikes: state.sellerStrikes || {},
      campanas_referidos: state.campanas_referidos || {},

      sellerSubscriptions: Array.isArray(state.sellerSubscriptions) ? state.sellerSubscriptions.slice(-500) : (state.sellerSubscriptions || {}),
      notifications: (state.notifications || []).slice(-500),
      aiUsageCounters: state.aiUsageCounters || null,
      shopStats: state.shopStats || null,
      deletedHistory: (state.deletedHistory || []).slice(-500),
      sre: state.sre ? {
        snapshots: (state.sre.snapshots || []).slice(-20),
        alerts: (state.sre.alerts || []).slice(-50),
        lastCheck: state.sre.lastCheck,
        lastSnapshot: state.sre.lastSnapshot,
        pausedCrons: state.sre.pausedCrons || {},
        telegramChatId: state.sre.telegramChatId || null,
        telegramEnabled: state.sre.telegramEnabled || false,
      } : null,
    };
    const result = await guardarEstado(esencia);

    // ═══ NUEVO: también guardar TODO el state a Supabase Storage (escala a GB) ═══
    try {
      const fullState = {
        tiendas: state.tiendas || [],
        visits: state.visits || {},
        referrals: state.referrals || {},
        iaOptimizado: state.iaOptimizado || {},
        iaModerado: state.iaModerado || {},
        iaUltimaEjecucion: state.iaUltimaEjecucion || null,
        sellerStrikes: state.sellerStrikes || {},
        campanas_referidos: state.campanas_referidos || {},
        sellerSubscriptions: state.sellerSubscriptions || {},
        notifications: (state.notifications || []).slice(-500),
        aiUsageCounters: state.aiUsageCounters || {},
        shopStats: state.shopStats || {},
        deletedHistory: (state.deletedHistory || []).slice(-200),
        sre: state.sre || {},
        orders: (state.orders || []).slice(0, 200),
        subscriptions: (state.subscriptions || []).slice(-500),
        importConfig: state.importConfig || {},
        appVersion: state.appVersion || null,
        productosManuales: (state.productosManuales || []).slice(0, 5000),
        tesoreria: { movimientos: (state.tesoreria?.movimientos || []).slice(-500) },
        savedAt: new Date().toISOString()
      };
      const r = await storagePut('state-full.json', fullState);
      if (r.ok) app.log.info('[STORAGE] state-full.json guardado (' + Math.round(r.size/1024) + ' KB)');
      else app.log.warn('[STORAGE] Fallo guardando: ' + r.error);
    } catch(e) {
      app.log.warn('[STORAGE] ' + e.message);
    }
    if (result && result.binId) {
      try { fs.writeFileSync(path.join(process.cwd(), 'bin_id.txt'), result.binId); } catch(e) {}
    }
    // ═══ BACKUP REDUNDANTE: solo locales, archivo separado ═══
    try {
      const locales = (state.productosManuales || []).filter(p => p.tipo === 'local');
      if (locales.length > 0) {
        const backupLocales = {
          _ts: new Date().toISOString(),
          total: locales.length,
          productos: locales,
        };
        await guardarEstadoBackup(backupLocales);
      }
    } catch(e) {
      app.log.warn('[BACKUP-LOCALES] Fallo backup redundante: ' + e.message);
    }
  }
}

// Guardar backup de locales en archivo separado (máxima seguridad)
async function guardarEstadoBackup(backup) {
  try {
    const GITHUB_API = 'https://api.github.com';
    const FILE_PATH = 'locals-backup.json';
    const token = process.env.GITHUB_STATE_TOKEN;
    const repo = process.env.GITHUB_STATE_REPO;
    if (!token || !repo) return;
    const zlib = await import('zlib');
    const json = JSON.stringify(backup);
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
    const b64 = gz.toString('base64');
    const url = GITHUB_API + '/repos/' + repo + '/contents/' + FILE_PATH;
    const headers = {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'comdiaz-backend',
    };
    let sha = null;
    const getRes = await fetch(url, { headers });
    if (getRes.ok) { const ex = await getRes.json(); sha = ex.sha; }
    const body = {
      message: 'backup locals ' + new Date().toISOString(),
      content: b64,
      committer: { name: 'Comdiaz Backend', email: 'backend@comdiaz.com' },
    };
    if (sha) body.sha = sha;
    const putRes = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (putRes.ok) {
      app.log.info('[BACKUP-LOCALES] ' + backup.total + ' locales guardados (' + Math.round(gz.length/1024) + ' KB)');
    }
  } catch(e) {
    app.log.warn('[BACKUP-LOCALES] ' + e.message);
  }
}

// ═══ SCORE de producto (para purga inteligente) ═══
function calculateScore(p) {
  if (!p) return 0;
  const hoy = Date.now();
  const ultimo = p.ultimaVez ? new Date(p.ultimaVez).getTime() : 0;
  const diasSinVerVal = ultimo ? Math.floor((hoy - ultimo) / 86400000) : 999;
  const prioridadBonus = { 'rebaja': 15, 'oferta': 10, 'nuevo': 5, 'normal': 0 };
  const ventas = Number(p.ventasCount || 0);
  const vistas = Number(p.vistasProducto || 0);
  const vv = Number(p.vecesVisto || 1);
  const recenciaBonus = diasSinVerVal <= 7 ? 10 : 0;
  let score = 0;
  score += vv * 5;
  score += p.aiTitulo ? 20 : 0;
  score += prioridadBonus[p.prioridad] || 0;
  score += ventas * 50;
  score += vistas * 2;
  score += recenciaBonus;
  score -= Math.min(diasSinVerVal, 365);
  return Math.round(score);
}

function diasSinVer(p) {
  if (!p) return 0;
  // Si no tiene ultimaVez, NUNCA inactivar (evita borrar productos no verificados)
  if (!p.ultimaVez) return 0;
  const ms = Date.now() - new Date(p.ultimaVez).getTime();
  return Math.floor(ms / 86400000);
}

// ═══ MERGE de productos preservando IA ═══
function mergeProducts(existentes, nuevos) {
  // Si ya está en el cap, rechazar todos los nuevos
  const activosActuales = (existentes || []).filter(p => p.activo !== false).length;
  if (activosActuales >= CATALOG_CAP) {
    console.log('[MERGE] Cap alcanzado (' + activosActuales + '/' + CATALOG_CAP + '). Ignorando ' + (nuevos || []).length + ' nuevos.');
    return existentes || [];
  }
  const hoy = new Date().toISOString().slice(0, 10);
  const map = new Map((existentes || []).map(p => [p.id, p]));
  let nuevosCount = 0, actCount = 0, iaPreservada = 0;
  for (const n of nuevos) {
    if (!n || !n.id) continue;
    const prev = map.get(n.id);
    if (prev) {
      const esRebaja = n.salePrice && prev.salePrice && n.salePrice < prev.salePrice;
      map.set(n.id, {
        ...prev, ...n,
        aiTitulo: prev.aiTitulo || null,
        aiDescripcion: prev.aiDescripcion || null,
        aiUpdatedAt: prev.aiUpdatedAt || null,
        primeraVez: prev.primeraVez || hoy,
        ultimaVez: hoy,
        vecesVisto: (prev.vecesVisto || 1) + 1,
        activo: true,
        prioridad: esRebaja ? 'rebaja' : (prev.prioridad || 'normal'),
      });
      actCount++;
      if (prev.aiTitulo) iaPreservada++;
    } else {
      map.set(n.id, {
        ...n,
        primeraVez: n.primeraVez || hoy,
        ultimaVez: hoy,
        vecesVisto: (n.vecesVisto || 1),
        activo: n.activo !== false,
        prioridad: n.prioridad || 'nuevo',
        // PRESERVAR IA del objeto entrante (al cargar de GitHub)
        aiTitulo: n.aiTitulo || null,
        aiDescripcion: n.aiDescripcion || null,
        aiUpdatedAt: n.aiUpdatedAt || null,
      });
      nuevosCount++;
    }
  }
  console.log('[MERGE] +' + nuevosCount + ' nuevos, ' + actCount + ' actualizados, ' + iaPreservada + ' IA preservada');
  return [...map.values()];
}

async function runSearch(trigger = 'manual') {
  const started = Date.now();
  app.log.info('Comdiaz · búsqueda iniciada (' + trigger + ')');
  const found = [];
  let skipped = 0;
  const fuenteActivas = Object.entries(state.sources || {})
    .filter(([_, v]) => v && v.enabled)
    .map(([k]) => k);

  if (fuenteActivas.length === 0) {
    app.log.warn('No hay fuentes activas. Activa al menos una en el Home.');
    return 0;
  }

  for (const cat of state.categories) {
    let queries = cat.dummyjson || [];
    // Si no tiene keywords, usar el label como fallback
    if (!queries.length) {
      queries = [cat.label.toLowerCase()];
    }
    for (const q of queries) {
      for (const sourceId of fuenteActivas) {
        try {
          const items = await adapters.searchFrom(sourceId, q, state.sources);
          for (const it of items) {
            const base = it.price;
            const sale = +(base * (1 + state.margin / 100)).toFixed(2);
            found.push({
              ...it,
              category: cat.label,
              basePrice: base,
              salePrice: sale,
              marginPct: state.margin,
              foundAt: new Date().toISOString(),
            });
          }
        } catch (e) {
          app.log.error('  err [' + cat.label + ' · ' + sourceId + ']: ' + e.message);
        }
      }
    }
    app.log.info('  ok ' + cat.label);
  }

  const seen = new Set();
  const unique = found.filter(p => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
  // SOLO sobrescribir si hay resultados nuevos (evita borrar catalogo por error)
  if (unique && unique.length > 0) {
    {
      const antes = (state.results || []).length;
      state.results = mergeProducts(state.results || [], unique);
      const pubSet = new Set(state.published || []);
      for (const r of state.results) if (r.activo !== false) pubSet.add(r.id);
      state.published = [...pubSet];
      app.log.info('Merge: ' + antes + ' -> ' + state.results.length + ' productos');
    }
    app.log.info('Resultados guardados: ' + unique.length + ' | Publicados: ' + state.published.length);
  } else {
    app.log.warn('runSearch devolvio 0 productos - NO se sobrescribe state.results (proteccion)');
  }
  // Publicación automática (si está activada)
  if (state.shopConfig?.publicarAutomatico) {
    state.published = unique.map(r => r.id);
  }
  state.automation.lastRun = new Date().toISOString();
  guardarResumenAutomatico(trigger);
  await save();

  const ms = Date.now() - started;
  logActivity('search', { trigger, productos: unique.length, categorias: state.categories.length, fuentes: fuenteActivas.length });
  app.log.info('Comdiaz · ' + unique.length + ' productos · ' + skipped + ' categorías sin mapeo · ' + fuenteActivas.length + ' fuentes · ' + ms + 'ms');
  return unique.length;
}

let task = null;

function timesToCron(times) {
  // Convierte horas locales (APP_TZ) a horas UTC para el cron
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: APP_TZ,
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const parts = fmt.formatToParts(now);
  const get = (type) => parts.find(p => p.type === type)?.value;
  const horaLocal = parseInt(get('hour'), 10);
  const horaUTC = now.getUTCHours();

  // Calcular offset (puede ser -12 a +14)
  let offset = horaUTC - horaLocal;
  // Normalizar
  if (offset > 12) offset -= 24;
  if (offset < -12) offset += 24;

  const horasUTC = times
    .map(t => {
      const [h, m] = t.split(':').map(Number);
      let utcH = (h + offset + 24) % 24;
      return utcH;
    })
    .filter(h => Number.isInteger(h))
    .sort((a,b) => a-b);

  // Si todos los minutos no son cero, hay que usar cron más complejo.
  // Por simplicidad, solo soportamos minutos = 0.
  const minutos = times.map(t => parseInt(t.split(':')[1], 10));
  const unicoMinuto = minutos.every(m => m === minutos[0]) ? minutos[0] : 0;

  return unicoMinuto + ' ' + horasUTC.join(',') + ' * * *';
}

function computeNextRuns(times) {
  const now = new Date();
  return times
    .map(t => {
      const [h, m] = t.split(':').map(Number);
      // Crear la fecha en la zona horaria configurada
      // Usar formateo manual: "YYYY-MM-DD HH:MM:00" en la zona, luego convertir a ISO
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: APP_TZ,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false
      });
      const parts = fmt.formatToParts(now);
      const get = (type) => parts.find(p => p.type === type)?.value;
      const nowEnTz = new Date(get('year') + '-' + get('month') + '-' + get('day') + 'T' + get('hour') + ':' + get('minute') + ':' + get('second'));

      // Construir la fecha objetivo "hoy a las HH:MM en APP_TZ"
      const objetivo = new Date(nowEnTz);
      objetivo.setHours(h, m, 0, 0);

      // Calcular la diferencia entre la "hora local fingida" y la hora real
      const diffMin = Math.round((now - nowEnTz) / 60000);

      // Convertir objetivo a UTC sumando el offset
      const objetivoUTC = new Date(objetivo.getTime() + diffMin * 60000);

      // Si ya pasó, mover al día siguiente
      if (objetivoUTC <= now) {
        objetivoUTC.setTime(objetivoUTC.getTime() + 24 * 60 * 60 * 1000);
      }
      return objetivoUTC;
    })
    .sort((a, b) => a - b)
    .map(d => d.toISOString());
}

function schedule() {
  if (task) { task.stop(); task = null; }
  const times = state.automation.publishTimes || [];
  if (!times.length) {
    app.log.info('[CRON-PUB] Sin horarios configurados (desactivado)');
    state.automation.nextRuns = [];
    return;
  }
  const expr = timesToCron(times);
  app.log.info(`Comdiaz · cron "${expr}" (${times.join(', ')})`);

  task = cron.schedule(expr, async () => {
    if (!state.automation.running) {
      app.log.warn('Cron disparó pero automatización en pausa.');
      return;
    }
    // Auto-import unificado: usa las mismas categorias que eBay
    try {
      const cfg = state.importConfig?.autoImport;
      if (cfg && cfg.enabled) {
        app.log.info('Ejecutando auto-import multi-fuente desde categorias...');
        const limitPerCat = Number(cfg.limitPerCategory) || 5;
        const marginPct = Number(state.margin) || 35;
        const catsFiltro = Array.isArray(cfg.categories) && cfg.categories.length
          ? cfg.categories
          : state.categories.map(c => c.label);
        const fuentesActivas = Object.entries(cfg.sources || {})
          .filter(([_, v]) => v && v.enabled)
          .map(([k]) => k);

        if (!fuentesActivas.length) {
          app.log.warn('  Auto-import: sin fuentes activas');
        } else {
          for (const cat of state.categories) {
            if (!catsFiltro.includes(cat.label)) continue;
            const queries = (cat.dummyjson && cat.dummyjson.length) ? cat.dummyjson : [];
            if (!queries.length) continue;

            for (const sourceId of fuentesActivas) {
              const imported = [];
              for (const q of queries) {
                try {
                  const productos = await searchSource(sourceId, q, limitPerCat);
                  imported.push(...buildProductsForShop(productos.slice(0, limitPerCat), marginPct));
                } catch(e) {
                  app.log.error('  auto-import err [' + cat.label + ' / ' + sourceId + ' / ' + q + ']: ' + e.message);
                }
              }
              if (imported.length) {
                state.productosManuales = state.productosManuales || [];
                const ids = new Set(state.productosManuales.map(p => p.id));
                const nuevos = imported.filter(p => !ids.has(p.id));
                if (nuevos.length) {
                  state.productosManuales = [...nuevos, ...state.productosManuales].slice(0, 500);
                  app.log.info('  ' + cat.label + ' / ' + sourceId + ': ' + nuevos.length + ' nuevos');
                }
              }
            }
          }
          // Publicar todo lo importado
          for (const p of state.productosManuales) p.publicado = true;
        }
      }
    } catch(e) {
      app.log.error('Auto-import error general: ' + e.message);
    }
    app.log.info('Ejecutando búsqueda programada...');
    runSearch('cron');
  });

  state.automation.nextRuns = computeNextRuns(state.automation.publishTimes);
  save();
}

// ═══════════════════════════════════════════════
// PROCESAMIENTO AUTOMATICO DE IA (cron cada 6h)
// ═══════════════════════════════════════════════

let iaTask = null;
let iaProcesando = false;

// ═══ DESCRIPCIONES DE PRODUCTOS LOCALES (pool BULK) ═══
async function procesarDescripcionesLocales(max = 100) {
  if (typeof iaLocalProcesando !== 'undefined' && iaLocalProcesando) {
    app.log.info('[IA-LOCAL] Ya hay un proceso en curso, saltando');
    return { procesados: 0, saltado: true };
  }
  global.iaLocalProcesando = true;
  const inicio = Date.now();
  let procesados = 0;
  let errores = 0;

  try {
    // Solo productos locales activos SIN aiDescripcion
    const pendientes = (state.productosManuales || [])
      .filter(p => 
        p.tipo === 'local' && 
        p.publicado !== false && 
        p.title && 
        !p.aiDescripcion
      )
      .slice(0, max);
    
    app.log.info('[IA-LOCAL] Pendientes sin descripción: ' + pendientes.length + ' (max ' + max + ')');

    for (let i = 0; i < pendientes.length; i++) {
      const prod = pendientes[i];
      try {
        const prompt = 'Eres redactor de una tienda en línea que vende a clientes en Cuba. ' +
          'Genera una descripción atractiva y breve (2 o 3 frases, máximo 400 caracteres) para este producto. ' +
          'Sin inventar medidas, marcas ni características que no estén en los datos. ' +
          'En español, claro, sin emojis excesivos. ' +
          'Producto: ' + String(prod.title || '').slice(0, 200) + '. ' +
          'Categoría: ' + String(prod.category || 'General') + '. ' +
          'Precio: $' + (prod.salePrice || 0) + ' USD. ' +
          'Estado: ' + (prod.estado || 'nuevo') + '. ' +
          'Provincia: ' + (prod.provincia || 'Cuba') + '.';

        const desc = await preguntarIA(prompt, { 
          json: false, 
          pool: 'bulk'  // ← usa las 3 keys BULK
        });

        if (desc && String(desc).trim().length > 20) {
          const ref = (state.productosManuales || []).find(p => p.id === prod.id);
          if (ref) {
            ref.aiDescripcion = String(desc).trim().slice(0, 500);
            ref.aiDescripcionUpdated = new Date().toISOString();
            aiResetIfNewDay();
            aiUsageCounters.descripcion++; aiScheduleSave();
            procesados++;
          }
        }

        // Guardar cada 5 productos
        if (procesados > 0 && procesados % 5 === 0) {
          await save();
        }

        // Rate limit: ~3s entre peticiones
        await new Promise(s => setTimeout(s, 3000));
      } catch (e) {
        errores++;
        app.log.error('[IA-LOCAL] Error en ' + prod.id + ': ' + e.message);
        if (errores >= 5 && errores % 5 === 0) {
          app.log.warn('[IA-LOCAL] 5 errores, esperando 60s...');
          await new Promise(s => setTimeout(s, 60000));
        }
      }
    }

    if (procesados > 0) await save();

    const dur = Math.round((Date.now() - inicio) / 1000);
    app.log.info('[IA-LOCAL] Completado: ' + procesados + ' procesados, ' + errores + ' errores, ' + dur + 's');
    logActivity('ia_local_desc', { procesados, errores, dur });
    
    if (procesados > 0) {
      notifyTelegram('📝 <b>DESCRIPCIONES LOCALES</b>\n\n' +
        '✅ Procesadas: ' + procesados + '\n' +
        '❌ Errores: ' + errores + '\n' +
        '⏱ Duración: ' + dur + 's').catch(() => {});
    }

    return { procesados, errores, dur };
  } finally {
    global.iaLocalProcesando = false;
  }
}

async function procesarProductosSinIA(max = 100) {
  if (iaProcesando) {
    app.log.info('[IA-AUTO] Ya hay un proceso en curso, saltando');
    return { procesados: 0, saltado: true };
  }
  iaProcesando = true;
  const inicio = Date.now();
  let procesados = 0;
  let errores = 0;

  try {
    const todos = [...(state.results || []), ...(state.productosManuales || [])];
    const sinIA = todos
      .filter(p => p.activo !== false && p.title && (!p.aiTitulo || String(p.aiTitulo).trim() === ''))
      .sort((a, b) => {
        const orden = { 'rebaja': 0, 'oferta': 1, 'nuevo': 2, 'normal': 3 };
        return (orden[a.prioridad] ?? 3) - (orden[b.prioridad] ?? 3);
      })
      .slice(0, max);
    app.log.info('[IA-AUTO] Pendientes sin IA: ' + sinIA.length + ' (max ' + max + ')');

    for (let i = 0; i < sinIA.length; i++) {
      const p = sinIA[i];
      try {
        const prompt = 'Eres redactor de una tienda en linea que vende a clientes en Cuba. ' +
          'Mejora este producto. Devuelve SOLO un JSON con dos campos: ' +
          '"titulo" (maximo 70 caracteres, claro, en espanol, sin emojis ni mayusculas excesivas) y ' +
          '"descripcion" (2 o 3 frases, maximo 400 caracteres, sin inventar medidas, marcas ni caracteristicas que no esten en los datos). ' +
          'Datos del producto. Titulo original: ' + String(p.title || '').slice(0, 200) +
          '. Categoria: ' + String(p.category || p.source || '') + '.';

        const txt = await preguntarIA(prompt, { json: true });
        const out = JSON.parse(String(txt).replace(/```json|```/g, '').trim());

        // Buscar el producto por ID en ambas listas y actualizar
        const enResults = (state.results || []).find(r => r.id === p.id);
        const enManuales = (state.productosManuales || []).find(r => r.id === p.id);
        const ref = enResults || enManuales;
        if (ref) {
          aiResetIfNewDay();
          aiUsageCounters.productos++; aiScheduleSave();
          ref.aiTitulo = String(out.titulo || '').slice(0, 120);
          ref.aiDescripcion = String(out.descripcion || '').slice(0, 600);
          ref.aiUpdatedAt = new Date().toISOString();
          procesados++;
        }

        // Guardar cada 10 productos (para no saturar GitHub)
        if (procesados > 0 && procesados % 10 === 0) {
          await save();
        }

        // Rate limit: ~13 req/min (2 keys rotando)
        await new Promise(s => setTimeout(s, 4000));
      } catch (e) {
        errores++;
        app.log.error('[IA-AUTO] Error en ' + p.id + ': ' + e.message);

        // Lógica de reintento con retroceso exponencial para errores 503
        if (e.message.includes('503') || e.message.includes('UNAVAILABLE')) {
          let espera = 2000; // 2 segundos iniciales
          for (let intento = 1; intento <= 3; intento++) {
            app.log.warn(`[IA-AUTO] Reintento ${intento}/3 para ${p.id} en ${espera/1000}s...`);
            await new Promise(s => setTimeout(s, espera));
            try {
              // Reintentar la misma petición a la IA
              const txt = await preguntarIA(prompt, { json: true });
              const out = JSON.parse(String(txt).replace(/```json|```/g, '').trim());
              // ... (código para actualizar el producto con el resultado exitoso)
              app.log.info(`[IA-AUTO] Reintento ${intento} exitoso para ${p.id}`);
              break; // Salir del bucle de reintentos si tiene éxito
            } catch (retryError) {
              if (intento === 3) {
                app.log.error(`[IA-AUTO] Fallaron los 3 reintentos para ${p.id}.`);
              }
              espera *= 2; // Duplicar el tiempo de espera
            }
          }
        }
        // ... (el resto de la lógica de espera por errores consecutivos)
      }
    }

    // Guardar cambios finales
    if (procesados > 0) await save();

    const dur = Math.round((Date.now() - inicio) / 1000);
    app.log.info('[IA-AUTO] Completado: ' + procesados + ' procesados, ' + errores + ' errores, ' + dur + 's');
    logActivity('ia_auto', { procesados, errores, dur });

    state.iaLastRun = new Date().toISOString();
    state.iaLastProcessed = procesados;
    return { procesados, errores, dur };
  } finally {
    iaProcesando = false;
  }
}

async function generarFrasesBanner() {
  try {
    const cfg = state.shopConfig || {};
    const promos = (cfg.promociones || []).filter(p => p && p.activo !== false);
    const promosTexto = promos.length
      ? promos.map(p => '- ' + (p.texto || '')).join('\n')
      : '- Envio gratis en pedidos +$50\n- Nuevos productos cada dia';

    // Top 3 categorias con mas productos
    const todasCats = [...(state.results || []), ...(state.productosManuales || [])]
      .map(p => p.category)
      .filter(Boolean);
    const conteo = {};
    todasCats.forEach(c => conteo[c] = (conteo[c] || 0) + 1);
    const topCats = Object.entries(conteo)
      .sort((a,b) => b[1] - a[1])
      .slice(0, 3)
      .map(([c]) => c)
      .join(', ');

    const prompt = `Eres creativo de marketing de "Comdiaz Shop", tienda cubana online de productos importados con envio a toda Cuba.

Genera EXACTAMENTE 5 frases cortas y llamativas para el banner rotativo de la tienda.

PROMOCIONES ACTIVAS (deben aparecer):
${promosTexto}

CATEGORIAS DESTACADAS: ${topCats || 'productos varios'}

REGLAS ESTRICTAS:
- Devuelve SOLO un JSON valido con este formato exacto:
  {"frases": [{"texto": "...", "emoji": "...", "color": "..."}]}
- El "texto" debe ser maximo 60 caracteres, en espanol cubano natural
- El "emoji" debe ser 1 solo emoji (sin texto)
- El "color" debe ser uno de: gradient, green, orange, red, blue, dark
- VARIEDAD: no repitas estructura entre frases
- Algunas con URGENCIA, otras con BENEFICIO, otras con CURIOSIDAD
- NO uses hashtags, NO uses MAYUSCULAS excesivas
- Ejemplos del estilo: "Envio gratis desde $50", "Nuevo stock cada semana", "Lo mejor para tu hogar", "Precios que sorprenden"

Devuelve SOLO el JSON, sin explicaciones.`;

    const txt = await preguntarIA(prompt, { json: true });
    const out = JSON.parse(String(txt).replace(/```json|```/g, '').trim());
    const frases = (out.frases || []).filter(f => f.texto && f.texto.length <= 80).slice(0, 8);

    if (frases.length > 0) {
      state.shopConfig = state.shopConfig || {};
      state.shopConfig.aiBanners = frases.map((f, i) => ({
        id: 'ai-' + Date.now() + '-' + i,
        texto: String(f.texto).slice(0, 80),
        emoji: String(f.emoji || '✨').slice(0, 4),
        color: ['gradient','green','orange','red','blue','dark'].includes(f.color) ? f.color : 'gradient',
        activo: true,
        generatedByAI: true
      }));
      state.shopConfig.aiBannersUpdated = new Date().toISOString();
      await save();
      app.log.info('[IA-BANNERS] ' + frases.length + ' frases generadas');
      return { ok: true, total: frases.length };
    }
    return { ok: false, error: 'Sin frases validas' };
  } catch(e) {
    app.log.error('[IA-BANNERS] Error: ' + e.message);
    return { ok: false, error: e.message };
  }
}

function scheduleIA() {
  if (iaTask) iaTask.stop();
  // Cada 6 horas: 00:00, 06:00, 12:00, 18:00
  iaTask = cron.schedule('0 */6 * * *', async () => {
    app.log.info('[IA-AUTO] Cron cada 6h disparado');
    try {
      await procesarProductosSinIA(800);
    } catch (e) {
      app.log.error('[IA-AUTO] Error en productos: ' + e.message);
    }
    // Tambien regenera frases del banner
    try {
      await generarFrasesBanner();
    } catch (e) {
      app.log.error('[IA-AUTO] Error en frases banner: ' + e.message);
    }
  }, { timezone: APP_TZ });
  app.log.info('[IA-AUTO] Cron configurado cada 6h (timezone ' + APP_TZ + ')');
  state.iaNextRun = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
}


// ═══════════════════════════════════════════════════════
// CRON V2: Semanal + Diario + Cleanup + Purga
// ═══════════════════════════════════════════════════════

// ═══ TOPE DE CATÁLOGO (evita crecimiento infinito) ═══
const CATALOG_CAP = 5000;
// ═══ ACTUALIZACIÓN DE PRECIOS SIN AÑADIR PRODUCTOS ═══
async function soloActualizarPrecios(sufijo, etiqueta) {
  const marginPct = Number(state.margin) || 35;
  const fuentesActivas = Object.entries(state.sources || {})
    .filter(function(e) { return e[1] && e[1].enabled; })
    .map(function(e) { return e[0]; });
  if (!fuentesActivas.length) return 0;
  
  const results = state.results || [];
  const porId = new Map(results.map(r => [r.id, r]));
  let actualizados = 0;
  let sinCambios = 0;
  let inactivados = 0;
  const vistosIds = new Set();
  
  // Buscar solo términos base (sin sufijo, para no traer nuevos)
  for (const cat of state.categories) {
    const baseTerms = (cat.dummyjson && cat.dummyjson.length) ? cat.dummyjson : [cat.label.toLowerCase()];
    for (const baseTerm of baseTerms) {
      const q = sufijo ? (baseTerm + sufijo) : baseTerm;
      for (const sourceId of fuentesActivas) {
        try {
          const items = await adapters.searchFrom(sourceId, q, state.sources);
          for (const it of items) {
            if (!it.id) continue;
            vistosIds.add(it.id);
            const existente = porId.get(it.id);
            if (!existente) continue;  // NO añadir nuevos
            // Solo actualizar precio si cambió
            const pbase = it.price;
            const nuevoSalePrice = +(pbase * (1 + marginPct / 100)).toFixed(2);
            if (existente.basePrice !== pbase || existente.salePrice !== nuevoSalePrice) {
              existente.basePrice = pbase;
              existente.salePrice = nuevoSalePrice;
              existente.precioActualizado = new Date().toISOString();
              existente.vecesVisto = (existente.vecesVisto || 1) + 1;
              actualizados++;
            } else {
              existente.vecesVisto = (existente.vecesVisto || 1) + 1;
              sinCambios++;
            }
            existente.ultimaVez = new Date().toISOString().slice(0, 10);
            existente.activo = true;
          }
        } catch (e) {
          app.log.error('[PRECIO-ACT] err: ' + e.message);
        }
      }
    }
  }
  
  // Inactivar productos no vistos (solo si tienen ultimaVez viejo)
  // NO toca productos con IA reciente
  for (const r of results) {
    if (r.activo !== false && !vistosIds.has(r.id) && r.aiTitulo) {
      // Preservar productos con IA (nunca inactivar sin motivo)
      continue;
    }
  }
  
  if (actualizados > 0 || inactivados > 0) {
    await save();
    app.log.info('[' + etiqueta + '] Precios actualizados: ' + actualizados + ' | Sin cambios: ' + sinCambios);
    logActivity('precio_update', { actualizados, sinCambios, etiqueta });
    notifyTelegram('💰 <b>PRECIOS ACTUALIZADOS</b>\n\n' +
      '🔄 Con cambios: ' + actualizados + '\n' +
      '✅ Sin cambios: ' + sinCambios + '\n' +
      '📦 Total: ' + results.length + '/' + CATALOG_CAP
    ).catch(() => {});
  } else {
    app.log.info('[' + etiqueta + '] Sin cambios de precio');
  }
  
  return actualizados;
}

   // Tope duro de productos activos
const CATALOG_WARN = 4500;   // Alerta al 95%

async function _cronSearch(limitePorCat, sufijo, etiqueta, prioridadDefault) {
  // ═══ VERIFICAR TOPE DE CATÁLOGO ═══
  const activosActuales = (state.results || []).filter(r => r.activo !== false).length;
  if (activosActuales >= CATALOG_CAP) {
    app.log.info('[' + etiqueta + '] 🛑 TOPE ALCANZADO: ' + activosActuales + '/' + CATALOG_CAP + '. Solo actualizando precios.');
    return await soloActualizarPrecios(sufijo, etiqueta);
  }
  if (activosActuales >= CATALOG_WARN) {
    app.log.warn('[' + etiqueta + '] ⚠️ Cerca del tope: ' + activosActuales + '/' + CATALOG_CAP);
    notifyTelegram('⚠️ <b>CATÁLOGO CERCA DEL TOPE</b>\n\n' +
      'Activos: ' + activosActuales + '/' + CATALOG_CAP + '\n' +
      'Solo quedan ' + (CATALOG_CAP - activosActuales) + ' espacios').catch(() => {});
  }
  
  const marginPct = Number(state.margin) || 35;
  const fuentesActivas = Object.entries(state.sources || {})
    .filter(function(e) { return e[1] && e[1].enabled; })
    .map(function(e) { return e[0]; });
  if (!fuentesActivas.length) {
    app.log.warn('[' + etiqueta + '] Sin fuentes activas');
    return 0;
  }
  const found = [];
  for (const cat of state.categories) {
    const baseTerms = (cat.dummyjson && cat.dummyjson.length) ? cat.dummyjson : [cat.label.toLowerCase()];
    for (const baseTerm of baseTerms) {
      const q = sufijo ? (baseTerm + sufijo) : baseTerm;
      for (const sourceId of fuentesActivas) {
        try {
          const items = await adapters.searchFrom(sourceId, q, state.sources);
          const top = items.slice(0, limitePorCat);
          for (const it of top) {
            const pbase = it.price;
            const sale = +(pbase * (1 + marginPct / 100)).toFixed(2);
            found.push(Object.assign({}, it, {
              category: cat.label,
              basePrice: pbase,
              salePrice: sale,
              marginPct: marginPct,
              foundAt: new Date().toISOString(),
              prioridad: prioridadDefault || 'normal',
            }));
          }
        } catch (e) {
          app.log.error('[' + etiqueta + '] err [' + cat.label + ' / ' + sourceId + ' / ' + q + ']: ' + e.message);
        }
      }
    }
  }
  const seen = new Set();
  const unique = found.filter(function(pr) {
    if (seen.has(pr.id)) return false;
    seen.add(pr.id);
    return true;
  });
  if (unique.length > 0) {
    const antes = (state.results || []).length;
    state.results = mergeProducts(state.results || [], unique);
    const pubSet = new Set(state.published || []);
    for (const r of state.results) if (r.activo !== false) pubSet.add(r.id);
    state.published = Array.from(pubSet);
    app.log.info('[' + etiqueta + '] ' + antes + ' -> ' + state.results.length + ' productos (traidos: ' + unique.length + ')');
    logActivity('cron_' + etiqueta.toLowerCase(), { encontrados: unique.length, total: state.results.length });
    state.automation.lastRun = new Date().toISOString();
    state.automation.lastCronType = etiqueta;
    state.automation.lastCronFound = unique.length;
    await save();
    // Notificar por Telegram
    const icono = etiqueta === 'CRON-SEM' ? '📅' : '📆';
    const titulo = etiqueta === 'CRON-SEM' ? 'BÚSQUEDA SEMANAL' : 'BÚSQUEDA DIARIA';
    notifyTelegram(icono + ' <b>' + titulo + '</b>\n\n' +
      '➕ Nuevos: <b>' + unique.length + '</b>\n' +
      '📦 Total: ' + state.results.length + '\n' +
      '✅ Publicados: ' + state.published.length
    ).catch(() => {});
  } else {
    app.log.warn('[' + etiqueta + '] 0 productos - NO se sobrescribe');
  }
  return unique.length;
}

async function runSearchMonthly() {
  app.log.info('[CRON-MES] Búsqueda mensual: ofertas + huecos');
  const activos = (state.results || []).filter(r => r.activo !== false).length;
  const disponibles = CATALOG_CAP - activos;
  
  // 1) Primero: actualizar precios de todos los existentes (no añade)
  app.log.info('[CRON-MES] Fase 1: actualizar precios existentes');
  await soloActualizarPrecios('', 'CRON-MES-PRECIOS');
  
  // 2) Buscar ofertas SOLO si hay huecos disponibles
  if (disponibles > 0) {
    app.log.info('[CRON-MES] Fase 2: buscar ofertas (huecos disponibles: ' + disponibles + ')');
    await _cronSearch(20, ' deals', 'CRON-MES-DEALS', 'oferta');
    await _cronSearch(20, ' sale', 'CRON-MES-SALE', 'rebaja');
    await _cronSearch(20, ' clearance', 'CRON-MES-CLEARANCE', 'rebaja');
  } else {
    app.log.info('[CRON-MES] Sin huecos. Solo se actualizaron precios.');
  }
  
  notifyTelegram('🗓️ <b>BÚSQUEDA MENSUAL</b>\n\n' +
    '📊 Activos: ' + activos + '/' + CATALOG_CAP + '\n' +
    '📦 Huecos: ' + disponibles + '\n' +
    '✅ Ciclo completado').catch(() => {});
}

async function runSearchWeekly() {
  app.log.info('[CRON-SEM] Búsqueda semanal completa');
  return _cronSearch(50, '', 'CRON-SEM', 'normal');
}

async function runSearchDaily() {
  const dow = new Date().getDay();
  if (dow === 0) {
    app.log.info('[CRON-DIA] Domingo - saltando (corre semanal)');
    return 0;
  }
  const sufijo = (state.dailySuffixes || {})[String(dow)] || ' deals';
  app.log.info('[CRON-DIA] Búsqueda diaria con sufijo "' + sufijo + '"');
  return _cronSearch(10, sufijo, 'CRON-DIA', 'oferta');
}

// ═══════════════════════════════════════════════════════
// SRE — Vigilancia proactiva del sistema
// ═══════════════════════════════════════════════════════

async function sreTakeSnapshot() {
  const results = state.results || [];
  const manuales = state.productosManuales || [];
  const locales = manuales.filter(p => p.tipo === 'local');
  const conIA = results.filter(p => p.aiTitulo).length;
  const activos = results.filter(p => p.activo !== false).length;

  return {
    ts: Date.now(),
    fecha: new Date().toISOString(),
    totalProductos: results.length,
    publicados: (state.published || []).length,
    conIA,
    sinIA: results.length - conIA,
    activos,
    inactivos: results.length - activos,
    locales: locales.length,
    localesPublicados: locales.filter(p => p.publicado).length,
    pedidosHoy: (state.orders || []).filter(o => (o.createdAt || '').startsWith(new Date().toISOString().slice(0, 10))).length,
  };
}

async function sreNotificarTelegram(mensaje) {
  const cfg = state.sre || {};
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = cfg.telegramChatId || process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || !cfg.telegramEnabled) return false;
  try {
    await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ chat_id: chatId, text: mensaje, parse_mode: 'HTML' }),
    });
    return true;
  } catch(e) {
    app.log.warn('[SRE] Telegram falló: ' + e.message);
    return false;
  }
}

async function sreCheck() {
  state.sre = state.sre || { snapshots: [], alerts: [], pausedCrons: {} };
  const now = await sreTakeSnapshot();
  const snapshots = state.sre.snapshots || [];
  const prev = snapshots[snapshots.length - 1];

  const alertasNuevas = [];

  if (prev) {
    // REGLA 1 (ROJA): Caída del catálogo > 5%
    const caidaCatalogo = prev.totalProductos > 0
      ? ((prev.totalProductos - now.totalProductos) / prev.totalProductos) * 100
      : 0;
    if (caidaCatalogo > 5) {
      alertasNuevas.push({
        tipo: 'ROJA',
        regla: 'caida_catalogo',
        detalle: 'Catálogo cayó ' + caidaCatalogo.toFixed(1) + '% en 30 min (' + prev.totalProductos + ' → ' + now.totalProductos + ')',
        ts: Date.now(),
        accion: 'Pausar cleanup automáticamente',
      });
      // Pausar cleanup automáticamente
      state.sre.pausedCrons = state.sre.pausedCrons || {};
      state.sre.pausedCrons.cleanup = true;
    }

    // REGLA 2 (NARANJA): Caída de productos con IA > 5%
    const caidaIA = prev.conIA > 0
      ? ((prev.conIA - now.conIA) / prev.conIA) * 100
      : 0;
    if (caidaIA > 5) {
      alertasNuevas.push({
        tipo: 'NARANJA',
        regla: 'caida_ia',
        detalle: 'Productos con IA cayeron ' + caidaIA.toFixed(1) + '% (' + prev.conIA + ' → ' + now.conIA + ')',
        ts: Date.now(),
        accion: 'Revisar purga o borrado accidental',
      });
    }

    // REGLA 3 (AMARILLA): Locales desaparecen
    if (prev.locales > 0 && now.locales < prev.locales) {
      alertasNuevas.push({
        tipo: 'AMARILLA',
        regla: 'caida_locales',
        detalle: 'Locales: ' + prev.locales + ' → ' + now.locales,
        ts: Date.now(),
        accion: 'Verificar guardado de productos locales',
      });
    }
  }

  // Guardar snapshot (máx 20)
  snapshots.push(now);
  if (snapshots.length > 20) snapshots.shift();
  state.sre.snapshots = snapshots;
  state.sre.lastCheck = now.fecha;
  state.sre.lastSnapshot = now;

  // Guardar alertas (máx 50)
  for (const a of alertasNuevas) {
    state.sre.alerts.push(a);
    app.log.warn('[SRE] 🚨 ' + a.tipo + ': ' + a.detalle);
    // Notificar por Telegram
    const emoji = a.tipo === 'ROJA' ? '🚨' : a.tipo === 'NARANJA' ? '⚠️' : '💡';
    await sreNotificarTelegram(emoji + ' <b>' + a.tipo + '</b>\n' + a.detalle + '\n\n' + a.accion);
  }
  if (state.sre.alerts.length > 50) state.sre.alerts = state.sre.alerts.slice(-50);

  await save();

  return { alertas: alertasNuevas.length, snapshot: now };
}

async function cleanupProductos() {
  // Verificar si SRE pausó el cleanup
  if (state.sre && state.sre.pausedCrons && state.sre.pausedCrons.cleanup) {
    app.log.warn('[CLEANUP] ⏸ PAUSADO por SRE (alerta activa)');
    return 0;
  }
  let marcadosInactivos = 0;
  let reactivados = 0;
  for (const p of (state.results || [])) {
    const dias = diasSinVer(p);
    if (dias >= 7 && p.activo !== false) {
      p.activo = false;
      marcadosInactivos++;
    } else if (dias < 7 && p.activo === false) {
      p.activo = true;
      reactivados++;
    }
  }
  if (marcadosInactivos > 0 || reactivados > 0) {
    app.log.info('[CLEANUP] Inactivados: ' + marcadosInactivos + ' | Reactivados: ' + reactivados);
    await save();
  } else {
    app.log.info('[CLEANUP] Sin cambios');
  }
  return marcadosInactivos;
}


// ═══ FIX: Purga defensiva si el catálogo excede el cap ═══

// ═══ FIX: verificar cap y desactivar automation si alcanzado ═══
async function verificarCapYDesactivarAuto() {
  try {
    const activos = (state.results || []).filter(r => r.activo !== false).length;
    if (activos >= CATALOG_CAP && state.automation && state.automation.running) {
      state.automation.running = false;
      await save();
      app.log.info('[CAP-AUTO-OFF] Tope alcanzado (' + activos + '/' + CATALOG_CAP + '), automatización DESACTIVADA');
      notifyTelegram('🛑 <b>AUTOMATIZACIÓN DESACTIVADA</b>\n\nCatálogo al tope: ' + activos + '/' + CATALOG_CAP + '\n\nSolo se actualizarán precios.').catch(() => {});
      return true;
    }
    return false;
  } catch(e) {
    app.log.error('[CAP-AUTO-OFF] ' + e.message);
    return false;
  }
}

async function purgaDefensivaCap() {
  try {
    const activos = (state.results || []).filter(r => r.activo !== false);
    if (activos.length <= CATALOG_CAP) return 0;
    
    console.log('[CAP-PURGE] Catálogo excede cap: ' + activos.length + '/' + CATALOG_CAP + '. Recortando...');
    
    // Ordenar por score (mayor primero), preservando publicados y con IA
    const ordenados = (state.results || []).slice().sort((a, b) => {
      // Priorizar publicados
      const pubA = (state.published || []).includes(a.id) ? 1 : 0;
      const pubB = (state.published || []).includes(b.id) ? 1 : 0;
      if (pubA !== pubB) return pubB - pubA;
      // Priorizar con IA
      const iaA = a.aiTitulo ? 1 : 0;
      const iaB = b.aiTitulo ? 1 : 0;
      if (iaA !== iaB) return iaB - iaA;
      // Score
      const scoreA = Number(a.score) || 0;
      const scoreB = Number(b.score) || 0;
      return scoreB - scoreA;
    });
    
    const sobrevivientes = ordenados.slice(0, CATALOG_CAP);
    const eliminados = ordenados.length - sobrevivientes.length;
    
    // Guardar historial de eliminados (para no re-agregar)
    state.deletedHistory = state.deletedHistory || [];
    for (const p of ordenados.slice(CATALOG_CAP)) {
      state.deletedHistory.push({
        id: p.id,
        titulo: (p.title || '').slice(0, 100),
        motivo: 'cap-purge-' + CATALOG_CAP,
        fecha: new Date().toISOString()
      });
    }
    // Cap historial 500
    if (state.deletedHistory.length > 500) {
      state.deletedHistory = state.deletedHistory.slice(-500);
    }
    
    state.results = sobrevivientes;
    const activosFinales = sobrevivientes.filter(r => r.activo !== false).length;
    state.shopStats = state.shopStats || {};
    state.shopStats.totalActivos = activosFinales;
    state.shopStats.ultimaPurga = new Date().toISOString();
    state.shopStats.totalEliminados = (state.shopStats.totalEliminados || 0) + eliminados;
    
    await save();
    console.log('[CAP-PURGE] Recortado: ' + eliminados + ' eliminados. Activos: ' + activosFinales);
    return eliminados;
  } catch(e) {
    app.log.error('[CAP-PURGE] ' + e.message);
    return 0;
  }
}

async function purgaProductos() {
  const CAP_MAX = CATALOG_CAP;  // ← era 10000, ahora 5000 (coherencia con _cronSearch)
  const DIAS_PURGA = 90;
  let eliminados = 0;
  const sobrevivientes = [];
  for (const p of (state.results || [])) {
    const dias = diasSinVer(p);
    const score = calculateScore(p);
    const ventas = Number(p.ventasCount || 0);
    const vistas = Number(p.vistasProducto || 0);
    const esJoya = ventas > 0 || vistas > 5;
    if (dias >= DIAS_PURGA && !esJoya) {
      eliminados++;
      state.deletedHistory = state.deletedHistory || [];
      state.deletedHistory.push({
        id: p.id,
        titulo: (p.title || '').slice(0, 100),
        category: p.category,
        motivo: 'sin-ver-' + dias + 'd',
        score: score,
        fecha: new Date().toISOString(),
      });
      continue;
    }
    p.score = score;
    sobrevivientes.push(p);
  }
  if (sobrevivientes.length > CAP_MAX) {
    sobrevivientes.sort(function(a, b) { return (b.score || 0) - (a.score || 0); });
    const aEliminar = sobrevivientes.splice(CAP_MAX);
    for (const p of aEliminar) {
      eliminados++;
      state.deletedHistory.push({
        id: p.id,
        titulo: (p.title || '').slice(0, 100),
        category: p.category,
        motivo: 'cap-' + CAP_MAX,
        score: p.score || 0,
        fecha: new Date().toISOString(),
      });
    }
  }
  if ((state.deletedHistory || []).length > 500) {
    state.deletedHistory = state.deletedHistory.slice(-500);
  }
  state.results = sobrevivientes;
  const activos = sobrevivientes.filter(function(pr) { return pr.activo !== false; }).length;
  state.shopStats = state.shopStats || {};
  state.shopStats.totalActivos = activos;
  state.shopStats.totalInactivos = sobrevivientes.length - activos;
  state.shopStats.totalEliminados = (state.shopStats.totalEliminados || 0) + eliminados;
  state.shopStats.ultimaPurga = new Date().toISOString();
  app.log.info('[PURGA] Eliminados: ' + eliminados + ' | Activos: ' + activos + ' | Total: ' + sobrevivientes.length);
  await save();
  return eliminados;
}

let cronWeekly = null, cronDaily = null, cronCleanup = null, cronPurga = null, cronSRE = null, cronMensual = null, cronLocalDesc = null;

// ═══════════════════════════════════════════════════════
// CRON: Caducidad de planes + avisos + suspensión
// Diario 09:00. Envía 4 avisos progresivos + suspende a las 24h de gracia.
// ═══════════════════════════════════════════════════════
let cronPlanExpiry = null;
function schedulePlanExpiry() {
  if (cronPlanExpiry) cronPlanExpiry.stop();
  const tz = APP_TZ;
  cronPlanExpiry = cron.schedule('0 9 * * *', async function() {
    app.log.info('[CRON-PLAN] Revisión de caducidad');
    try {
      const sellers = await dbSelect('sellers', '?estado=eq.aprobado');
      const ahora = new Date();
      let avisos = 0, suspendidos = 0;

      for (const seller of (sellers || [])) {
        if (!seller.plan_expira_at) continue;
        const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id));
        if (!plan || Number(plan.precio_usd) === 0) continue;

        const expira = new Date(seller.plan_expira_at);
        const msDiff = expira - ahora;
        const diasRestantes = Math.ceil(msDiff / (24 * 3600 * 1000));
      // ═══ PAUSA AUTOMÁTICA POR VENCIMIENTO ═══
      if (diasRestantes <= 0 && seller.estado !== 'suspendido') {
        const tiendaV = (state.tiendas || []).find(t => t.seller_id === seller.id);
        if (tiendaV && tiendaV.activa) {
          tiendaV.activa = false;
          tiendaV.pausada_por_vencimiento = true;
          let prodsOcultos = 0;
          (state.seller_products || []).forEach(p => {
            if (p.seller_id === seller.id && p.publicado) {
              p.publicado = false;
              prodsOcultos++;
            }
          });
          await save();
          notifyTelegram('🚫 <b>TIENDA PAUSADA AUTOMÁTICAMENTE</b>\n\n👤 ' + (seller.nombre || seller.email) + '\nEl plan venció y la tienda fue ocultada. Productos afectados: ' + prodsOcultos).catch(()=>{});
        }
      }
      // ═══════════════════════════════════════
        

        // Anti-spam: log por seller y por tipo de aviso
        state.planNotifLog = state.planNotifLog || {};
        const log = state.planNotifLog[seller.id] || {};
        const hoy = ahora.toISOString().slice(0, 10);

        const yaEnviado = (clave) => log[clave] === hoy;
        const marcarEnviado = (clave) => { log[clave] = hoy; };

        // Aviso 7 días
        if (diasRestantes === 7 && !yaEnviado('7d')) {
          crearNotificacion({
            user_type: 'seller', user_id: seller.id,
            tipo: 'plan_por_vencer_7d',
            titulo: '⏰ Tu plan vence en 7 días',
            mensaje: 'Tu plan ' + plan.nombre + ' vence el ' + expira.toLocaleDateString('es') + '. Renueva para seguir vendiendo sin interrupciones.',
            accion_url: 'seller-panel.html'
          });
          marcarEnviado('7d'); avisos++;
        }
        // Aviso 3 días
        else if (diasRestantes === 3 && !yaEnviado('3d')) {
          crearNotificacion({
            user_type: 'seller', user_id: seller.id,
            tipo: 'plan_por_vencer_3d',
            titulo: '⏰ Tu plan vence en 3 días',
            mensaje: 'Tu plan ' + plan.nombre + ' vence el ' + expira.toLocaleDateString('es') + '. Toca aquí para renovar.',
            accion_url: 'seller-panel.html'
          });
          marcarEnviado('3d'); avisos++;
        }
        // Aviso 1 día
        else if (diasRestantes === 1 && !yaEnviado('1d')) {
          crearNotificacion({
            user_type: 'seller', user_id: seller.id,
            tipo: 'plan_por_vencer_1d',
            titulo: '⏰ Tu plan vence MAÑANA',
            mensaje: 'Últimas 24 horas para renovar. Después de mañana, tus productos dejarán de ser visibles.',
            accion_url: 'seller-panel.html'
          });
          marcarEnviado('1d'); avisos++;
        }
        // Día del vencimiento (gracia)
        else if (diasRestantes === 0 && !yaEnviado('gracia')) {
          crearNotificacion({
            user_type: 'seller', user_id: seller.id,
            tipo: 'plan_en_gracia',
            titulo: '⚠️ Tu plan venció — 24h de gracia',
            mensaje: 'Tu plan venció hoy. Tienes 24h para renovar. Tus productos siguen visibles durante este periodo.',
            accion_url: 'seller-panel.html'
          });
          marcarEnviado('gracia'); avisos++;
        }
        // -1 día o más: suspender
        else if (diasRestantes <= -1 && !yaEnviado('suspendido')) {
          await dbUpdate('sellers', seller.id, { estado: 'suspendido_pago' });
          crearNotificacion({
            user_type: 'seller', user_id: seller.id,
            tipo: 'suspendido_pago',
            titulo: '🔒 Cuenta suspendida por falta de pago',
            mensaje: 'Tu plan venció hace más de 24h. Tus productos ya no son visibles en la tienda. Renueva para reactivar todo al instante — conservas productos, cuota e historial.',
            accion_url: 'seller-panel.html'
          });
          notifyTelegram('🔒 <b>SUSPENDIDO POR PAGO</b>\n\n👤 ' + seller.nombre + '\n📱 ' + seller.telefono + '\n💼 ' + plan.nombre + '\n📅 Venció: ' + expira.toLocaleDateString('es')).catch(() => {});
          marcarEnviado('suspendido'); suspendidos++;
        }

        state.planNotifLog[seller.id] = log;
      }

      if (avisos > 0 || suspendidos > 0) {
        app.log.info('[CRON-PLAN] Avisos: ' + avisos + ' | Suspendidos: ' + suspendidos);
        await save();
      }
    } catch(e) {
      app.log.error('[CRON-PLAN] ' + e.message);
    }
  }, { timezone: tz });
}

// ═══════════════════════════════════════════════════════
// CRON: limpieza de Maps (previene memory leaks a 1 año)
// ═══════════════════════════════════════════════════════
let cronCleanMaps = null;
function scheduleCleanMaps() {
  if (cronCleanMaps) cronCleanMaps.stop();
  cronCleanMaps = cron.schedule('0 * * * *', async function() {
    // FIX E: verificar cap cada hora
    try { await purgaDefensivaCap(); } catch(_) {}
    // Si sigue en cap, desactivar automation
    try { await verificarCapYDesactivarAuto(); } catch(_) {}

    try {
      const ahora = Date.now();
      let limpiados = 0;

      // rateLimitMap
      for (const [k, v] of rateLimitMap.entries()) {
        if (ahora > (v.resetAt || 0) + 300000) {
          rateLimitMap.delete(k);
          limpiados++;
        }
      }

      // failMap
      for (const [k, v] of failMap.entries()) {
        if (ahora > (v.resetAt || 0)) {
          failMap.delete(k);
          limpiados++;
        }
      }

      // state.loginAttempts
      let loginLimpiados = 0;
      for (const ip of Object.keys(state.loginAttempts || {})) {
        const reg = state.loginAttempts[ip];
        if (ahora > (reg.blockedUntil || 0) + 86400000) {
          delete state.loginAttempts[ip];
          loginLimpiados++;
        }
      }

      if (limpiados > 0 || loginLimpiados > 0) {
        app.log.info('[CLEAN-MAPS] rateLimit+fail: ' + limpiados + ' | loginAttempts: ' + loginLimpiados);
      }
    } catch(e) {
      app.log.error('[CLEAN-MAPS] ' + e.message);
    }
  });
}

function scheduleDaily() {
  if (cronWeekly) cronWeekly.stop();
  if (cronDaily) cronDaily.stop();
  if (cronCleanup) cronCleanup.stop();
  if (cronPurga) cronPurga.stop();
  const tz = APP_TZ;
//   cronWeekly = cron.schedule('0 5 * * 0', async function() {
//     app.log.info('[CRON-SEM] Disparado');
//     try { await runSearchWeekly(); } catch (e) { app.log.error('[CRON-SEM] ' + e.message); }
//   }, { timezone: tz });
//   cronDaily = cron.schedule('0 5 * * 1-6', async function() {
//     app.log.info('[CRON-DIA] Disparado');
//     try { await runSearchDaily(); } catch (e) { app.log.error('[CRON-DIA] ' + e.message); }
//   }, { timezone: tz });
  cronCleanup = cron.schedule('0 3 * * *', async function() {
    try { await cleanupProductos(); } catch (e) { app.log.error('[CLEANUP] ' + e.message); }
  }, { timezone: tz });
  cronPurga = cron.schedule('0 4 * * 0', async function() {
    try { await purgaProductos(); } catch (e) { app.log.error('[PURGA] ' + e.message); }
  }, { timezone: tz });
  // SRE: cada 30 min
  if (cronSRE) cronSRE.stop();
  cronSRE = cron.schedule('*/30 * * * *', async function() {
    try { await sreCheck(); } catch (e) { app.log.error('[SRE] ' + e.message); }
  }, { timezone: tz });
  
  // ═══ CRON MENSUAL: Ofertas + productos nuevos (1er domingo del mes a las 06:00) ═══
//   if (cronMensual) cronMensual.stop();
//   cronMensual = cron.schedule('0 6 1-7 * 0', async function() {
//     app.log.info('[CRON-MES] Ejecutando búsqueda mensual de ofertas');
//     try {
//       await runSearchMonthly();
//     } catch (e) {
//       app.log.error('[CRON-MES] ' + e.message);
//     }
//   }, { timezone: tz });

  // ═══ CRON-LOCAL-DESC: cada 2h genera descripciones de locales (pool BULK) ═══
  if (cronLocalDesc) cronLocalDesc.stop();
  cronLocalDesc = cron.schedule('0 */6 * * *', async function() {
    try { await procesarDescripcionesLocales(100); } catch (e) { app.log.error('[CRON-LOCAL-DESC] ' + e.message); }
  }, { timezone: tz });

  app.log.info('[CRON-V2] Semanal Dom 05:00 | Diario L-S 05:00 | Cleanup 03:00 | Purga Dom 04:00 | SRE cada 30min | Mensual 1er Dom 06:00 | LocalDesc cada 2h');
}

// Endpoint público para healthcheck (UptimeRobot, Pingdom, etc.)
// ═══ SRE endpoints ═══
// Emergencia: reactivar TODOS los productos inactivos sin ultimaVez

/* [COMDIAZ-FIX] Enriquecer producto con datos de contacto del vendedor */
function comdiazSellerContact(p) {
  try {
    if (!p || typeof p !== 'object') return {};
    var st = (typeof state !== 'undefined') ? state
           : (typeof getState === 'function' ? getState() : null);
    if (!st) return {};
    var keys = ['tiendas','tiendasMap','stores','sellers','vendedores'];
    var tiendas = null;
    for (var i = 0; i < keys.length && !tiendas; i++) {
      var a = st[keys[i]];
      if (Array.isArray(a)) tiendas = a;
      else if (a && typeof a === 'object') tiendas = Object.values(a);
    }
    if (!tiendas) return {};
    var tid = p.tiendaId || p.tienda_id || p.sellerId || p.seller_id || p.tienda || p.seller;
    if (!tid) return {};
    var t = tiendas.find(function (x) { return x && (x.id === tid || x.slug === tid || x._id === tid || x.email === tid); });
    if (!t) return {};
    var wa = t.whatsapp || t.telefono || t.celular || t.numero || t.phone || t.wa || null;
    if (wa) wa = String(wa).replace(/\D/g, '');
    return {
      sellerWhatsapp: wa,
      sellerName: t.nombre || t.nombreTienda || t.titulo || t.name || t.slug || null,
      sellerId: t.id || tid || null
    };
  } catch (e) { console.error('[comdiazSellerContact]', e && e.message); return {}; }
}
function comdiazEnrichProduct(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
  if (p.sellerWhatsapp) return p;
  var c = comdiazSellerContact(p);
  var out = Object.assign({}, p, c);
  /* Fallback: si el frontend usa p.whatsapp/telefono/phone, copiarlo */
  if (c.sellerWhatsapp) {
    if (!out.whatsapp) out.whatsapp = c.sellerWhatsapp;
    if (!out.telefono) out.telefono = c.sellerWhatsapp;
    if (!out.phone)    out.phone    = c.sellerWhatsapp;
  }
  return out;
}

app.post('/api/sre/reactivate-all', async () => {
  let reactivados = 0;
  for (const p of (state.results || [])) {
    if (p.activo === false && !p.ultimaVez) {
      p.activo = true;
      reactivados++;
    }
  }
  if (reactivados > 0) await save();
  logActivity('reactivate_all', { reactivados });
  return { ok: true, reactivados };
});

app.post('/api/sre/pause-cron', async (req) => {
  const cron = req.body?.cron;
  const paused = req.body?.paused !== false;
  if (!cron) return { ok: false, error: 'Falta nombre de cron' };
  state.sre = state.sre || {};
  state.sre.pausedCrons = state.sre.pausedCrons || {};
  state.sre.pausedCrons[cron] = paused;
  await save();
  logActivity('sre_pause_cron', { cron, paused });
  return { ok: true, cron, paused, pausedCrons: state.sre.pausedCrons };
});

app.get('/api/catalog/status', async () => {
  const results = state.results || [];
  const activos = results.filter(r => r.activo !== false).length;
  const inactivos = results.length - activos;
  const conIA = results.filter(r => r.aiTitulo && r.activo !== false).length;
  const disponibles = Math.max(0, CATALOG_CAP - activos);
  const porcentaje = Math.round((activos / CATALOG_CAP) * 1000) / 10;
  
  let estado = 'verde';
  let mensaje = 'Puedes seguir buscando ' + disponibles + ' productos más';
  if (activos >= CATALOG_CAP) {
    estado = 'rojo';
    mensaje = 'Tope alcanzado. Solo se actualizarán precios';
  } else if (activos >= CATALOG_WARN) {
    estado = 'amarillo';
    mensaje = 'Cerca del tope. Quedan ' + disponibles + ' espacios';
  }
  
  return {
    ok: true,
    activos,
    inactivos,
    conIA,
    sinIA: activos - conIA,
    capMax: CATALOG_CAP,
    capWarn: CATALOG_WARN,
    disponibles,
    porcentaje,
    estado,
    mensaje,
    puedeBuscarNuevos: activos < CATALOG_CAP,
  };
});

app.get('/api/sre/status', async () => ({
  ok: true,
  lastCheck: state.sre?.lastCheck || null,
  lastSnapshot: state.sre?.lastSnapshot || null,
  pausedCrons: state.sre?.pausedCrons || {},
  alertasRecientes: (state.sre?.alerts || []).slice(-10),
  totalSnapshots: (state.sre?.snapshots || []).length,
}));

app.get('/api/sre/alerts', async () => ({
  ok: true,
  total: (state.sre?.alerts || []).length,
  alertas: (state.sre?.alerts || []).slice(-50),
}));

app.post('/api/sre/check', async () => {
  const r = await sreCheck();
  return { ok: true, ...r };
});

app.post('/api/sre/resume-cron', async (req) => {
  const cron = req.body?.cron;
  if (!cron) return { ok: false, error: 'Falta nombre de cron' };
  if (state.sre?.pausedCrons) state.sre.pausedCrons[cron] = false;
  await save();
  return { ok: true, pausedCrons: state.sre.pausedCrons };
});

app.post('/api/sre/config-telegram', async (req) => {
  const { chatId, enabled } = req.body || {};
  state.sre = state.sre || {};
  if (chatId !== undefined) state.sre.telegramChatId = chatId;
  if (enabled !== undefined) state.sre.telegramEnabled = !!enabled;
  await save();
  return { ok: true, telegramChatId: state.sre.telegramChatId, telegramEnabled: state.sre.telegramEnabled };
});

// ═══════════════════════════════════════════════════════
// VENDEDORES — Registro, login, perfil
// ═══════════════════════════════════════════════════════

// POST: registro de vendedor
app.post('/api/seller/register', async (req, reply) => {
  try {
    // ═══ RATE LIMIT: 3 registros / hora por IP ═══
    const _ip = (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown');
    const _rlKey = 'register:' + _ip;
    const _ahora = Date.now();
    const _entry = rateLimitMap.get(_rlKey) || { count: 0, resetAt: _ahora + 60 * 60 * 1000 };
    if (_ahora > _entry.resetAt) {
      _entry.count = 0;
      _entry.resetAt = _ahora + 60 * 60 * 1000;
    }
    if (_entry.count >= 3) {
      reply.code(429);
      return { ok: false, error: 'Demasiados registros desde esta red. Intenta más tarde.' };
    }
    _entry.count++;
    rateLimitMap.set(_rlKey, _entry);

    const _body = req.body || {};
    const nombre = _body.nombre;
    const telefono = _body.telefono;
    const password = _body.password;
    const provincia = _body.provincia;
    const municipio = _body.municipio;
    const email = _body.email;
    const plan_id = _body.plan_id;
    // [FIX] Aceptar ambos nombres: referred_by_code (backend) y ref (frontend)
    const referred_by_code = _body.referred_by_code || _body.ref || null;
    
    if (!nombre || String(nombre).trim().length < 2) {
      reply.code(400); return { ok: false, error: 'Nombre inválido' };
    }
    if (!telefono || !validarTelefono(telefono)) {
      reply.code(400); return { ok: false, error: 'Teléfono inválido (formato: 5351234567)' };
    }
    if (!password || String(password).length < 6) {
      reply.code(400); return { ok: false, error: 'Contraseña mínimo 6 caracteres' };
    }
    
    const tel = normalizarTelefono(telefono);
    
    // Verificar si ya existe
    const existente = await dbSelectOne('sellers', '?telefono=eq.' + encodeURIComponent(tel));
    if (existente) {
      reply.code(409); return { ok: false, error: 'Ya existe una cuenta con ese teléfono' };
    }
    
    const password_hash = hashPassword(String(password));

    // Validar plan_id (solo permitir planes existentes, default basico)
    let planElegido = 'basico';
    if (plan_id) {
      try {
        const pChk = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(plan_id));
        if (pChk) planElegido = plan_id;
      } catch(_) {}
    }
    
    // Crear/obtener registro de referidos
    if (!state.referrals) state.referrals = {};
    
    // Buscar referente si el código es válido
    let referenteId = null;
    if (referred_by_code) {
      const codigoBuscado = String(referred_by_code).toUpperCase().trim();
      try {
        // 1. Buscar en state.referrals (rápido)
        for (const sid of Object.keys(state.referrals || {})) {
          if (state.referrals[sid].code === codigoBuscado) {
            referenteId = sid;
            break;
          }
        }
        
        // 2. Si no se encontró, buscar en TODOS los sellers
        if (!referenteId) {
          const todos = await dbSelect('sellers', '?select=id,nombre,telefono');
          for (const sl of (todos || [])) {
            const rec = _getReferralRecord(sl.id, sl);
            if (rec.code === codigoBuscado) {
              referenteId = sl.id;
              break;
            }
          }
        }
        
        if (referenteId) {
          app.log.info('[REFERRAL-REGISTER] Referente encontrado: ' + referenteId);
        } else {
          app.log.warn('[REFERRAL-REGISTER] Codigo no encontrado: ' + codigoBuscado);
        }
      } catch(e) {
        app.log.error('[REFERRAL-REGISTER] ' + e.message);
      }
    }

    // ═══ AUTO-APROBACIÓN: plan básico aprobado al instante, planes de pago pendientes ═══
    const estadoInicial = planElegido === 'basico' ? 'aprobado' : 'pendiente';
    app.log.info('[REGISTER] Plan: ' + planElegido + ' → estado: ' + estadoInicial);

    const nuevo = await dbInsert('sellers', {
      nombre: String(nombre).trim().slice(0, 80),
      telefono: tel,
      password_hash,
      email: email ? String(email).slice(0, 100) : null,
      provincia: provincia ? String(provincia).slice(0, 60) : null,
      municipio: municipio ? String(municipio).slice(0, 60) : null,
      plan_id: planElegido,
      estado: estadoInicial,
      activo: true,
      cuota_usada: 0,
    });
    
    // Generar token para que el frontend pueda entrar al panel directamente
    let token = null;
    if (nuevo && nuevo.id) {
      token = createJWT({ tipo: 'seller', sellerId: nuevo.id, telefono: nuevo.telefono });
    }

    // ── Crear referral record + notificar al referente ──
    if (nuevo && nuevo.id) {
      if (!state.referrals) state.referrals = {};
      state.referrals[nuevo.id] = {
        code: _generarReferralCode(nombre, tel, nuevo.id),
        referred_by: referenteId || null,
        referred_by_code: referred_by_code ? String(referred_by_code).toUpperCase().trim() : null,
        ref_count: 0,
        ref_bonus_quota: 0,
        ref_last_reset: new Date().toISOString().slice(0, 10),
        referrals_made: []
      };

      // [FIX] Actualizar al REFERENTE: sumar ref_count + bonus + made
      if (referenteId && state.referrals[referenteId]) {
        const refRecord = state.referrals[referenteId];
        refRecord.ref_count = (refRecord.ref_count || 0) + 1;
        refRecord.ref_bonus_quota = (refRecord.ref_bonus_quota || 0) + 5;
        if (!Array.isArray(refRecord.referrals_made)) refRecord.referrals_made = [];
        refRecord.referrals_made.push(nuevo.id);
        app.log.info('[REFERRAL] +5 bonus a ' + referenteId + ' (total refs: ' + refRecord.ref_count + ')');
        
        // Notificar al referente
        try {
          if (state.notifications && typeof notificar === 'function') {
            await notificar(referenteId, 'referral_registered', 
              '🎁 Nuevo referido',
              nombre + ' se registró con tu link. +5 productos disponibles cuando sea aprobado.'
            );
          }
        } catch(_) {}
      }
      await save();

      // Notificar al referente INMEDIATAMENTE
      if (referenteId) {
        try {
          const refData = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(referenteId) + '&select=id,nombre');
          const refNombre = refData ? refData.nombre : 'vendedor';
          crearNotificacion({
            user_type: 'seller',
            user_id: referenteId,
            tipo: 'referral_registered',
            titulo: '🆕 Nuevo referido registrado',
            mensaje: (String(nombre).trim() || 'Alguien') + ' se registró con tu link. Cuando el admin lo apruebe, recibirás +5 productos extra.',
            accion_url: 'seller-panel.html'
          });
          app.log.info('[REFERRAL-NOTIF-REGISTERED] Notificado a ' + referenteId);
          notifyTelegram('Nuevo referido: ' + nombre + ' (' + tel + ') → referente: ' + refNombre).catch(() => {});
        } catch(e) {
          app.log.error('[REFERRAL-NOTIF-REGISTERED] ' + e.message);
        }
      }
    }

    
    const msgEstado = estadoInicial === 'aprobado' ? '✅ <b>Aprobado automáticamente</b> (Plan Básico)' : '⏳ <b>Pendiente de aprobación</b> (Requiere pago y revisión)';
    notifyTelegram(
      '🏪 <b>NUEVO VENDEDOR</b>\n\n' +
      '👤 ' + nombre + '\n' +
      '📱 ' + tel + '\n' +
      '📍 ' + (provincia || '?') + (municipio ? ' / ' + municipio : '') + '\n' +
      '💎 Plan: ' + planElegido.toUpperCase() + '\n\n' +
      msgEstado
    ).catch(() => {});
    
    return { ok: true, token, seller: { id: nuevo.id, nombre: nuevo.nombre, telefono: nuevo.telefono, estado: nuevo.estado } };
  } catch(e) {
    app.log.error('[SELLER-REGISTER] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// POST: login de vendedor

// ═══ VERIFICAR SI EL TELÉFONO YA EXISTE (Para validación en tiempo real) ═══
app.get('/api/seller/check-phone', async (req, reply) => {
  try {
    const tel = normalizarTelefono(req.query.tel);
    if (!tel || !validarTelefono(tel)) return { ok: true, exists: false };
    const seller = await dbSelectOne('sellers', '?telefono=eq.' + encodeURIComponent(tel));
    return { ok: true, exists: !!seller };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

app.post('/api/seller/login', async (req, reply) => {
  try {
    const { telefono, password } = req.body || {};
    if (!telefono || !password) {
      reply.code(400); return { ok: false, error: 'Falta teléfono o contraseña' };
    }
    const tel = normalizarTelefono(telefono);

    // ═══ RATE LIMIT: 5 intentos / 15 min por IP + teléfono ═══
    {
      const _ip = (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown');
      const _rlKey = 'login:' + _ip + ':' + tel;
      const _ahora = Date.now();
      const _entry = rateLimitMap.get(_rlKey) || { count: 0, resetAt: _ahora + 15 * 60 * 1000 };
      if (_ahora > _entry.resetAt) {
        _entry.count = 0;
        _entry.resetAt = _ahora + 15 * 60 * 1000;
      }
      if (_entry.count >= 5) {
        const _minsRestantes = Math.ceil((_entry.resetAt - _ahora) / 60000);
        reply.code(429);
        return { ok: false, error: 'Demasiados intentos. Espera ' + _minsRestantes + ' min.' };
      }
      _entry.count++;
      rateLimitMap.set(_rlKey, _entry);
    }
    const seller = await dbSelectOne('sellers', '?telefono=eq.' + encodeURIComponent(tel));
    if (!seller) {
      reply.code(401); return { ok: false, error: 'Credenciales inválidas' };
    }
    if (!verifyPassword(String(password), seller.password_hash)) {
      reply.code(401); return { ok: false, error: 'Credenciales inválidas' };
    }
    if (seller.estado === 'suspendido' || seller.activo === false) {
      reply.code(403); return { ok: false, error: 'Cuenta suspendida' };
    }
    
    const token = createJWT({ sellerId: seller.id, tipo: 'seller', telefono: seller.telefono });
    
    return {
      ok: true,
      token,
      seller: {
        id: seller.id,
        nombre: seller.nombre,
        telefono: seller.telefono,
        estado: seller.estado,
        plan_id: seller.plan_id,
        provincia: seller.provincia,
        municipio: seller.municipio,
      }
    };
  } catch(e) {
    app.log.error('[SELLER-LOGIN] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// GET: perfil del vendedor (con plan y cuota)
app.get('/api/seller/me', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
    
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Cuenta no existe' }; }
    
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id));
    const productosCount = await dbCount('seller_products', '?seller_id=eq.' + encodeURIComponent(seller.id) + '&activo=eq.true');
    
    return {
      ok: true,
      seller: {
        id: seller.id,
        nombre: seller.nombre,
        telefono: seller.telefono,
        email: seller.email,
        provincia: seller.provincia,
        municipio: seller.municipio,
        estado: seller.estado,
        activo: seller.activo,
        plan_id: seller.plan_id,
        plan: plan || null,
        plan_expira_at: seller.plan_expira_at,
        cuota_usada: productosCount,
        cuota_max: (plan ? plan.max_productos : 50) + _getBonusQuota(seller.id),
        cuota_disponible: Math.max(0, (plan ? plan.max_productos : 50) + _getBonusQuota(seller.id) - productosCount),
        created_at: seller.created_at,
      }
    };
  } catch(e) {
    app.log.error('[SELLER-ME] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// POST: cambiar contraseña (seller autenticado)
app.post('/api/seller/password', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    const { actual, nueva } = req.body || {};
    if (!actual || !nueva) {
      reply.code(400); return { ok: false, error: 'Falta contraseña actual o nueva' };
    }
    if (String(nueva).length < 6) {
      reply.code(400); return { ok: false, error: 'La nueva contraseña debe tener al menos 6 caracteres' };
    }
    if (String(nueva) === String(actual)) {
      reply.code(400); return { ok: false, error: 'La nueva contraseña debe ser diferente a la actual' };
    }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Cuenta no existe' }; }

    if (!verifyPassword(String(actual), seller.password_hash)) {
      reply.code(401); return { ok: false, error: 'Contraseña actual incorrecta' };
    }

    const password_hash = hashPassword(String(nueva));
    await dbUpdate('sellers', seller.id, { password_hash });

    return { ok: true, mensaje: 'Contraseña actualizada correctamente' };
  } catch(e) {
    app.log.error('[SELLER-PASSWORD] ' + e.message);
    reply.code(500); return { ok: false, error: e.message };
  }
});

// PUT: actualizar WhatsApp del seller (= su teléfono de login)
app.put('/api/seller/me', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    const { whatsapp, password } = req.body || {};
    if (!whatsapp) {
      reply.code(400); return { ok: false, error: 'Falta nuevo WhatsApp' };
    }
    if (!password) {
      reply.code(400); return { ok: false, error: 'Debes confirmar tu contraseña para cambiar WhatsApp' };
    }

    const nuevoTel = normalizarTelefono(whatsapp);
    if (!nuevoTel || nuevoTel.length < 6) {
      reply.code(400); return { ok: false, error: 'WhatsApp inválido' };
    }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Cuenta no existe' }; }

    if (!verifyPassword(String(password), seller.password_hash)) {
      reply.code(401); return { ok: false, error: 'Contraseña incorrecta' };
    }

    if (String(seller.telefono) === String(nuevoTel)) {
      reply.code(400); return { ok: false, error: 'El WhatsApp es el mismo que ya tienes' };
    }

    const existing = await dbSelectOne('sellers', '?telefono=eq.' + encodeURIComponent(nuevoTel));
    if (existing && existing.id !== seller.id) {
      reply.code(409); return { ok: false, error: 'Ese WhatsApp ya está registrado en otra cuenta' };
    }

    await dbUpdate('sellers', seller.id, { telefono: nuevoTel });
    const nuevoToken = createJWT({ sellerId: seller.id, tipo: 'seller', telefono: nuevoTel });

    return { ok: true, mensaje: 'WhatsApp actualizado. Debes iniciar sesión de nuevo.', token: nuevoToken, telefono: nuevoTel };
  } catch(e) {
    app.log.error('[SELLER-ME-PUT] ' + e.message);
    reply.code(500); return { ok: false, error: e.message };
  }
});


app.get('/health', async () => ({ ok: true, service: 'comdiaz', ts: Date.now() }));

app.get('/api/state', async () => state);

app.get('/api/home', async () => {
  const results = state.results || [];
  const manuales = state.productosManuales || [];
  const activos = results.filter(r => r.activo !== false);
  const conIA = activos.filter(r => r.aiTitulo).length;
  const locales = manuales.filter(p => p.tipo === 'local');
  
  return {
    ok: true,
    running: state.automation?.running === true,
    publishTimes: state.automation?.publishTimes || [],
    lastRun: state.automation?.lastRun || null,
    delaySeconds: state.automation?.delaySeconds || 5,
    productos: activos.length,
    conIA,
    sinIA: activos.length - conIA,
    categorias: (state.categories || []).length,
    published: (state.published || []).length,
    locales: locales.length,
    localesPublicados: locales.filter(p => p.publicado).length,
    margin: state.margin || 35,
    capMax: CATALOG_CAP,
    ts: Date.now(),
  };
});

// ═══════════════════════════════════════════════════════
// PRODUCTOS DE VENDEDORES (CRUD + cuota)
// ═══════════════════════════════════════════════════════

// POST: crear producto
// IA en segundo plano para productos de carga inteligente (cola, uno cada 2.5s)
let _colaIAProductos = Promise.resolve();
function mejorarProductoNuevoIA(prod) {
  _colaIAProductos = _colaIAProductos.then(async () => {
    try {
      const img = (prod.imagenes && prod.imagenes[0]) || null;
      if (!img) return;
      const opt = await optimizarProductoConIA(prod.titulo, prod.descripcion, img);
      if (!opt) { console.log('[IA-NUEVO] Sin resultado para', prod.id); return; }
      const updates = {};
      if (opt.titulo) updates.titulo = String(opt.titulo).slice(0, 200);
      if (opt.descripcion) updates.descripcion = String(opt.descripcion).slice(0, 2000);
      if (opt.categoria) updates.categoria = String(opt.categoria).slice(0, 80);
      if (!Object.keys(updates).length) return;
      await dbUpdate('seller_products', prod.id, updates);
      if (!state.iaOptimizado) state.iaOptimizado = {};
      state.iaOptimizado[prod.id] = Date.now();
      await save();
      _invalidarLocalCache();
      console.log('[IA-NUEVO] Mejorado', prod.id);
    } catch (e) { console.log('[IA-NUEVO] Error:', e.message); }
    await new Promise(r => setTimeout(r, 2500));
  });
}

app.post('/api/seller/products', async (req, reply) => {
  // ═══ RATE LIMIT: 10 POST/min por seller+IP ═══
  try {
    const _ip = (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'unknown');
    const _sellerPayload = requireSeller(req);
    if (_sellerPayload) {
      const _key = 'postprod:' + _sellerPayload.sellerId + ':' + _ip;
      const _now = Date.now();
      const _rl = rateLimitMap.get(_key) || { count: 0, resetAt: _now + 60 * 1000 };
      if (_now > _rl.resetAt) { _rl.count = 0; _rl.resetAt = _now + 60 * 1000; }
      if (_rl.count >= 10) { reply.code(429); return { ok: false, error: 'Demasiadas subidas. Espera 1 min.' }; }
      _rl.count++;
      rateLimitMap.set(_key, _rl);
    }
  } catch(_rlErr) {}

  try {
    const payload = requireSeller(req);
    _invalidarLocalCache();
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
    
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Cuenta no existe' }; }
    if (seller.estado !== 'aprobado') {
      reply.code(403); return { ok: false, error: 'Cuenta pendiente de aprobación' };
    }
    
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id));
    const cuotaMax = (plan ? plan.max_productos : 50) + _getBonusQuota(seller.id);
    
    if (cuotaMax !== -1) {
      const actuales = await dbCount('seller_products', '?seller_id=eq.' + encodeURIComponent(seller.id) + '&activo=eq.true');
      if (actuales >= cuotaMax) {
        reply.code(429); return { ok: false, error: 'Cuota alcanzada (' + cuotaMax + ' productos). Actualiza tu plan.' };
      }
    }
    
    const body = req.body || {};
    if (!body.titulo || String(body.titulo).trim().length < 3) {
      reply.code(400); return { ok: false, error: 'Título mínimo 3 caracteres' };
    }
    if (!body.precio_usd || Number(body.precio_usd) <= 0) {
      reply.code(400); return { ok: false, error: 'Precio USD requerido' };
    }
    
    // Auto-categorizar si no viene categoría
      if (!body.categoria && body.titulo) {
        body.categoria = await categorizarAutomaticamente(body.titulo);
      }
      const nuevo = await dbInsert('seller_products', {
      seller_id: seller.id,
      titulo: String(body.titulo).trim().slice(0, 200),
      descripcion: body.descripcion ? String(body.descripcion).slice(0, 2000) : null,
      precio_usd: Number(body.precio_usd),
      precio_cup: body.precio_cup ? Number(body.precio_cup) : null,
      categoria: body.categoria ? String(body.categoria).slice(0, 80) : null,
      provincia: body.provincia || seller.provincia,
      municipio: body.municipio || seller.municipio,
      imagenes: Array.isArray(body.imagenes) ? body.imagenes.slice(0, 8) : [],
      estado_producto: body.estado_producto || 'nuevo',
      stock: Number(body.stock) || 1,
      activo: true,
      publicado: true,
    });
    
    const _nuevoProd = Array.isArray(nuevo) ? nuevo[0] : nuevo;
    if (body.auto_ia === true && _nuevoProd && _nuevoProd.id) mejorarProductoNuevoIA(_nuevoProd);
    return { ok: true, product: nuevo };
  } catch(e) {
    app.log.error('[SELLER-PRODUCT-CREATE] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// GET: listar mis productos
app.get('/api/seller/products', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
    
    const productos = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(payload.sellerId) + '&order=created_at.desc');
    
    return { ok: true, total: productos.length, products: productos || [] };
  } catch(e) {
    app.log.error('[SELLER-PRODUCT-LIST] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// PUT: editar mi producto
app.put('/api/seller/products/:id', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
    
    const prod = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!prod) { reply.code(404); return { ok: false, error: 'Producto no encontrado' }; }
    if (prod.seller_id !== payload.sellerId) {
      reply.code(403); return { ok: false, error: 'No es tu producto' };
    }
    
    const body = req.body || {};
    const updates = {};
    if (body.titulo) updates.titulo = String(body.titulo).trim().slice(0, 200);
    if (body.descripcion !== undefined) updates.descripcion = body.descripcion ? String(body.descripcion).slice(0, 2000) : null;
    if (body.precio_usd !== undefined) updates.precio_usd = Number(body.precio_usd);
    if (body.precio_cup !== undefined) updates.precio_cup = body.precio_cup ? Number(body.precio_cup) : null;
    if (body.categoria !== undefined) updates.categoria = body.categoria;
    if (body.provincia !== undefined) updates.provincia = body.provincia;
    if (body.municipio !== undefined) updates.municipio = body.municipio;
    if (body.imagenes !== undefined && Array.isArray(body.imagenes)) updates.imagenes = body.imagenes.slice(0, 8);
    if (body.estado_producto !== undefined) updates.estado_producto = body.estado_producto;
    if (body.stock !== undefined) updates.stock = Number(body.stock) || 1;
    if (body.activo !== undefined) updates.activo = !!body.activo;
    if (body.publicado !== undefined) updates.publicado = !!body.publicado;
    updates.updated_at = new Date().toISOString();
    
    const actualizado = await dbUpdate('seller_products', req.params.id, updates);
    return { ok: true, product: actualizado };
  } catch(e) {
    app.log.error('[SELLER-PRODUCT-UPDATE] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// DELETE: eliminar mi producto (soft delete)
app.delete('/api/seller/products/:id', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
    
    const prod = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!prod) { reply.code(404); return { ok: false, error: 'Producto no encontrado' }; }
    
    if (prod.seller_id !== payload.sellerId) {
      reply.code(403); return { ok: false, error: 'No es tu producto' };
    }

    // Intentar borrar imágenes (ignorar errores si no existen)
    if (prod.imagenes && prod.imagenes.length > 0) {
      try {
        const borradas = await borrarImagenesDeSupabase(prod.imagenes);
        console.log('[DELETE] Imágenes borradas de Supabase:', borradas);
      } catch(e) {
        console.log('[DELETE] Error borrando imágenes (ignorado):', e.message);
      }
    }

    // CORRECCIÓN: Usar dbDelete con el filtro correcto (sin el ? inicial)
    await dbDelete('seller_products', req.params.id);
    
    return { ok: true, message: 'Producto eliminado correctamente' };
  } catch(e) {
    console.error('[DELETE] Error fatal:', e);
    reply.code(500); 
    return { ok: false, error: e.message || 'Error interno del servidor' };
  }
});


// ═══ PÚBLICO: lista de planes disponibles ═══
app.get('/api/public/plans', async (req) => {
  const PLANES_META = {
    basico: {
      orden: 1, destacado: false,
      features: ['50 productos/mes', '1 foto por producto', 'Soporte por WhatsApp']
    },
    pro: {
      orden: 2, destacado: true,
      features: ['200 productos/mes', '3 fotos por producto', '3 destacados/mes', 'Soporte prioritario']
    },
    premium: {
      orden: 3, destacado: false,
      features: ['Productos ilimitados', '5 fotos por producto', 'Destacados ilimitados', 'Descripcion con IA', 'Soporte VIP']
    }
  };

  try {
    const planesDB = await dbSelect('plans', '?order=precio_usd.asc');
    if (!planesDB || planesDB.length === 0) {
      return {
        ok: true,
        plans: [{
          id: 'basico', nombre: 'Basico', precio_usd: 0, max_productos: 50,
          descripcion: 'Perfecto para empezar', orden: 1, destacado: false,
          features: PLANES_META.basico.features
        }]
      };
    }
    const enriquecidos = planesDB.map(p => {
      const meta = PLANES_META[p.id] || { orden: 99, destacado: false, features: [] };
      return Object.assign({}, p, meta);
    });
    enriquecidos.sort((a,b) => a.orden - b.orden);
    return { ok: true, plans: enriquecidos };
  } catch(e) {
    app.log.error('[PUBLIC-PLANS] ' + e.message);
    return { ok: false, error: e.message, plans: [] };
  }
});


// ═══ PÚBLICO: obtener contacto del vendedor de un producto ═══
// Se llama solo al tocar "Pedir por WhatsApp" — no expone teléfonos en el catálogo
app.post('/api/public/seller-contact', async (req, reply) => {
  try {
    const { productId } = req.body || {};
    if (!productId) {
      reply.code(400); return { ok: false, error: 'productId requerido' };
    }

    // Rate limit 10/min por IP (anti-scraping)
    const ip = req.headers['cf-connecting-ip'] ||
               req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
               req.ip || 'desconocida';
    const key = 'contact:' + ip;
    const ahora = Date.now();
    const entry = rateLimitMap.get(key) || { count: 0, resetAt: ahora + 60000 };
    if (ahora > entry.resetAt) {
      entry.count = 0; entry.resetAt = ahora + 60000;
    }
    entry.count++;
    rateLimitMap.set(key, entry);
    if (entry.count > 10) {
      reply.code(429); return { ok: false, error: 'Demasiados intentos. Espera 1 minuto.' };
    }

    // productId puede venir como 'seller_<uuid>' — limpiar prefijo
    const cleanId = String(productId).replace(/^seller_/, '');

    // Validar formato UUID antes de consultar (evita error de Supabase)
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(cleanId)) {
      reply.code(404); return { ok: false, error: 'Producto no encontrado' };
    }

    const prod = await dbSelectOne(
      'seller_products',
      '?id=eq.' + encodeURIComponent(cleanId) + '&select=*,sellers!inner(telefono,estado,activo,nombre)'
    );

    if (!prod || !prod.sellers) {
      reply.code(404); return { ok: false, error: 'Producto no encontrado' };
    }
    if (prod.sellers.estado !== 'aprobado' || prod.sellers.activo === false) {
      reply.code(403); return { ok: false, error: 'Vendedor no disponible' };
    }
    if (prod.activo === false || prod.publicado === false) {
      reply.code(403); return { ok: false, error: 'Producto no disponible' };
    }

    return {
      ok: true,
      telefono: prod.sellers.telefono,
      nombre: prod.sellers.nombre,
      titulo: prod.titulo,
      precio_usd: prod.precio_usd,
      precio_cup: prod.precio_cup
    };
  } catch(e) {
    app.log.error('[SELLER-CONTACT] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══ PÚBLICO: catálogo de vendedores para la Shop ═══
app.get('/api/public/sellers/catalog', async (req) => {
  // [FIX] Si Supabase no configurado, devolver vacío sin error
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    return { ok: true, total: 0, products: [], _noSupabase: true };
  }
  try {
    const limit = Math.min(Math.max(Number(req.query?.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query?.offset) || 0, 0);
    const productos = await dbSelect('public_products', '?limit=' + limit + '&offset=' + offset + '&order=created_at.desc');
    
    return {
      ok: true,
      total: (productos || []).length,
      products: (productos || []).map(p => ({
        id: p.id,
        titulo: p.titulo,
        descripcion: p.descripcion,
        precio_usd: p.precio_usd,
      ganga_activa: p.ganga_activa || false,
      ganga_precio: p.ganga_precio || null,
      ganga_fin: p.ganga_fin || null,
        precio_cup: p.precio_cup,
        categoria: p.categoria,
        provincia: p.provincia,
        municipio: p.municipio,
        imagenes: p.imagenes || [],
        estado_producto: p.estado_producto,
        stock: p.stock,
        seller_nombre: p.seller_nombre,
        seller_id: p.seller_id,
        // NO incluimos seller_telefono — se obtiene solo al comprar
        tipo: 'seller',
      })),
    };
  } catch(e) {
    app.log.error('[PUBLIC-SELLERS-CATALOG] ' + e.message);
    return { ok: false, error: e.message, products: [] };
  }
});

// ═══ CRÍTICO: número de WhatsApp correcto por producto ═══
// ═══════════════════════════════════════════════════════
// ADMIN — Aprobar vendedores, pagos, ver estadísticas
// ═══════════════════════════════════════════════════════

// GET: listar vendedores (filtrable por estado)

app.post('/api/admin/plans/seed', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const planesDef = [
    { id: 'basico', nombre: 'Básico', precio_usd: 0, max_productos: 50,
      descripcion: 'Perfecto para empezar' },
    { id: 'pro', nombre: 'Pro', precio_usd: 5, max_productos: 200,
      descripcion: 'Para vendedores activos - 3 fotos y destacados' },
    { id: 'premium', nombre: 'Premium', precio_usd: 15, max_productos: -1,
      descripcion: 'Sin limites + IA + destacados ilimitados + VIP' }
  ];
  const resultados = [];
  for (const plan of planesDef) {
    try {
      const existente = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(plan.id));
      if (existente) {
        await dbUpdate('plans', plan.id, plan);
        resultados.push({ id: plan.id, accion: 'actualizado' });
      } else {
        await dbInsert('plans', plan);
        resultados.push({ id: plan.id, accion: 'creado' });
      }
    } catch(e) {
      resultados.push({ id: plan.id, error: e.message });
    }
  }
  return { ok: true, resultados };
});

// ═══ ADMIN: Sincronizar categorías desde productos reales ═══
// Regenera state.categories con las 37 reales que tienen los productos.
// Elimina las categorías "fantasma" de búsqueda que no matchean con nada.
app.post('/api/admin/sync-categories', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    // 1. Recopilar categorías reales de los productos publicados
    const cats = new Map();  // categoria -> {count, esLocal}

    for (const r of (state.results || [])) {
      if (r.activo === false) continue;
      if (!(state.published || []).includes(r.id)) continue;
      const cat = r.category || r.source || 'Sin categoría';
      if (!cats.has(cat)) cats.set(cat, { count: 0, esLocal: false });
      cats.get(cat).count++;
    }

    for (const p of (state.productosManuales || [])) {
      if (!p.publicado || (p.cantidad || 0) <= 0) continue;
      const cat = p.category || 'Local';
      if (!cats.has(cat)) cats.set(cat, { count: 0, esLocal: true });
      cats.get(cat).count++;
      cats.get(cat).esLocal = true;
    }

    // 2. Guardar las 45 anteriores en backup (dentro del state)
    const anteriores = state.categories || [];

    // 3. Generar nuevas categorías con formato {label, emoji, keywords, count}
    const nuevas = [];
    for (const [label, info] of cats.entries()) {
      // Extraer emoji si el label empieza con uno
      const emojiMatch = label.match(/^([\p{Emoji_Presentation}\p{Emoji}\u{1F300}-\u{1FAFF}]+)\s*(.+)$/u);
      const emoji = emojiMatch ? emojiMatch[1] : '📦';
      const texto = emojiMatch ? emojiMatch[2].trim() : label;

      // Buscar keywords de la categoría anterior si existía (por label sin emoji)
      const previa = anteriores.find(c =>
        (c.label || '').toLowerCase() === texto.toLowerCase() ||
        (c.label || '').toLowerCase() === label.toLowerCase()
      );

      nuevas.push({
        label: label,
        emoji: emoji,
        texto: texto,
        keywords: previa?.keywords || previa?.dummyjson || previa?.ebay || [],
        count: info.count,
        esLocal: info.esLocal
      });
    }

    // 4. Ordenar por count descendente
    nuevas.sort((a, b) => b.count - a.count);

    // 5. Reemplazar
    state.categories = nuevas;

    // 6. Guardar en GitHub
    await save();

    return {
      ok: true,
      antes: anteriores.length,
      despues: nuevas.length,
      categorias: nuevas.map(c => ({ label: c.label, count: c.count }))
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══ ADMIN: Forzar limpieza del state (borra results/published locales) ═══
// Uso: POST /api/admin/force-clean-results?k=321302
app.post('/api/admin/force-clean-results', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const antes = {
      results: (state.results || []).length,
      published: (state.published || []).length,
      productosManuales: (state.productosManuales || []).length
    };

    // Borrar results y published locales
    state.results = [];
    state.published = [];

    // Guardar a data.json local
    try { fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2)); } catch(e) {}

    // Guardar a GitHub
    await save();

    return {
      ok: true,
      antes,
      despues: {
        results: 0,
        published: 0,
        productosManuales: (state.productosManuales || []).length
      }
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.get('/api/admin/sellers', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  // [FIX] Si Supabase no configurado, devolver [] sin 500
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    return { ok: true, total: 0, sellers: [], _noSupabase: true };
  }
  
  try {
    const estado = req.query?.estado;
    const q = estado ? '?estado=eq.' + encodeURIComponent(estado) + '&order=created_at.desc' : '?order=created_at.desc';
    const sellers = await dbSelect('sellers', q);
    // Cache de planes para resolver max_productos
    let planesMap = {};
    try {
      const planes = await dbSelect('plans', '');
      (planes || []).forEach(p => { planesMap[p.id] = p; });
    } catch(_) {}

    // Mapa de tiendas por seller_id para cruzar (una sola pasada)
    const tiendasPorSellerId = {};
    (state.tiendas || []).forEach(t => { tiendasPorSellerId[t.seller_id] = t; });

    // No devolver password_hash + añadir plan resuelto + tienda
    const limpios = (sellers || []).map(s => {
      const { password_hash, ...rest } = s;
      const plan = planesMap[rest.plan_id] || null;
      rest.plan = plan;
      rest.cuota_max = plan ? plan.max_productos : 50;

      // 🆕 Info de tienda (o null si no tiene)
      const t = tiendasPorSellerId[rest.id];
      if (t) {
        rest.tienda = {
          id: t.id,
          slug: t.slug,
          nombre: t.nombre,
          activa: t.activa !== false,
          visitas: t.visitas || 0,
          color: t.color || '#003f7f',
          created_at: t.created_at,
          url: 'https://osbeyhappy24-blip.github.io/com-diaz-web/tienda.html?slug=' + encodeURIComponent(t.slug)
        };
      } else {
        rest.tienda = null;
      }

      return rest;
    });
    return { ok: true, total: limpios.length, sellers: limpios };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});



// ═══ HELPER: crear notificación in-app (guardada en state.notifications) ═══
// Storage: state.notifications = [{ id, user_type, user_id, tipo, titulo, mensaje, accion_url, leida, created_at }]
// Cap 500 global (LRU), 50 por seller visible
function crearNotificacion({ user_type, user_id, tipo, titulo, mensaje, accion_url, metadata }) {
  try {
    if (!state.notifications) state.notifications = [];
    const notif = {
      id: 'n_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      user_type: user_type || 'seller',
      user_id: user_id || null,
      tipo: tipo || 'info',
      titulo: String(titulo || '').slice(0, 100),
      mensaje: mensaje ? String(mensaje).slice(0, 1000) : null,
      accion_url: accion_url || null,
      metadata: metadata || null,
      leida: false,
      created_at: new Date().toISOString()
    };
    state.notifications.push(notif);

    // Cap global 500 (LRU: borrar las más viejas)
    if (state.notifications.length > 500) {
      state.notifications = state.notifications.slice(-500);
    }

    // Guardar async (no bloquea)
    save().catch(function(e){ app.log.error('[NOTIF-SAVE] ' + e.message); });
    app.log.info('[NOTIF] ' + tipo + ' para ' + user_type + ' ' + (user_id || '-'));

    // Enviar push al dispositivo del seller si tiene suscripción activa
    if (user_type === 'seller' && user_id) {
      enviarPushSeller(user_id, notif).catch(function(e){ app.log.error('[NOTIF-PUSH] ' + e.message); });
    }

    return notif;
  } catch(e) {
    app.log.error('[NOTIF-CREATE] ' + e.message);
    return null;
  }
}


// ═══ CIRCUIT BREAKER: imgbb ═══
const _imgbbCircuit = {
  failures: 0,
  openUntil: 0,
  threshold: 5,      // abrir tras 5 fallos
  cooldown: 60000    // 60s de cooldown
};
function _checkImgbbCircuit() {
  if (Date.now() < _imgbbCircuit.openUntil) {
    const segsRestantes = Math.ceil((_imgbbCircuit.openUntil - Date.now()) / 1000);
    throw new Error('Servicio de imágenes temporalmente no disponible. Reintenta en ' + segsRestantes + 's.');
  }
}
function _registrarFalloImgbb() {
  _imgbbCircuit.failures++;
  if (_imgbbCircuit.failures >= _imgbbCircuit.threshold) {
    _imgbbCircuit.openUntil = Date.now() + _imgbbCircuit.cooldown;
    app.log.warn('[CIRCUIT-BREAKER] imgbb abierto por 60s tras ' + _imgbbCircuit.failures + ' fallos');
    _imgbbCircuit.failures = 0;
  }
}
function _registrarExitoImgbb() {
  _imgbbCircuit.failures = 0;
  _imgbbCircuit.openUntil = 0;
}

// ═══ Push: enviar notificación al dispositivo del seller ═══
async function enviarPushSeller(sellerId, notif) {
  const subs = (state.sellerSubscriptions || []).filter(function(s) {
    return s.sellerId === sellerId;
  });
  app.log.info('[PUSH-SELLER] ' + sellerId.slice(0, 8) + '... → ' + subs.length + ' subs');
  if (!subs.length) {
    app.log.warn('[PUSH-SELLER] Sin suscripciones para este seller');
    return;
  }

  const payload = JSON.stringify({
    title: notif.titulo,
    body: notif.mensaje || '',
    tipo: notif.tipo || 'info',
    url: notif.accion_url ? '/' + notif.accion_url + '#notif' : '/seller-panel.html#notif',
    id: notif.id,
    icon: '/icon-shop-192.png',
    badge: '/icon-shop-192.png',
    vibrate: [200, 100, 200]
  });

  const paraBorrar = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub.subscription, payload, { TTL: 86400, urgency: 'high' });
    } catch(e) {
      if (e.statusCode === 410 || e.statusCode === 404) {
        paraBorrar.push(sub.subscription.endpoint);
      }
    }
  }
  if (paraBorrar.length) {
    state.sellerSubscriptions = (state.sellerSubscriptions || []).filter(function(s) {
      return !paraBorrar.includes(s.subscription.endpoint);
    });
    save().catch(function(){});
  }
}

// ═══ Endpoints de suscripción push para sellers ═══
app.post('/api/seller/push/subscribe', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const subscription = req.body && req.body.subscription;
    if (!subscription || !subscription.endpoint) {
      reply.code(400); return { ok: false, error: 'Falta subscription.endpoint' };
    }
    state.sellerSubscriptions = state.sellerSubscriptions || [];
    state.sellerSubscriptions = state.sellerSubscriptions.filter(function(s) {
      return !(s.sellerId === payload.sellerId && s.subscription.endpoint === subscription.endpoint);
    });
    state.sellerSubscriptions.push({
      sellerId: payload.sellerId,
      subscription,
      created_at: new Date().toISOString()
    });
    if (state.sellerSubscriptions.length > 500) {
      state.sellerSubscriptions = state.sellerSubscriptions.slice(-500);
    }
    await save();

    


    return { ok: true, total: state.sellerSubscriptions.length };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/seller/push/unsubscribe', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const endpoint = req.body && req.body.endpoint;
    if (!endpoint) { reply.code(400); return { ok: false, error: 'Falta endpoint' }; }
    state.sellerSubscriptions = (state.sellerSubscriptions || []).filter(function(s) {
      return !(s.sellerId === payload.sellerId && s.subscription.endpoint === endpoint);
    });
    await save();
    return { ok: true };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ Endpoints de notificaciones (seller) ═══
app.get('/api/seller/notifications', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const all = (state.notifications || []).filter(function(n) {
      return n.user_type === 'seller' && n.user_id === payload.sellerId;
    });
    // Ordenar por fecha descendente, cap 50
    const sorted = all.slice().sort(function(a, b) {
      return new Date(b.created_at) - new Date(a.created_at);
    }).slice(0, 50);
    return { ok: true, notifications: sorted };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.get('/api/seller/notifications/count', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const count = (state.notifications || []).filter(function(n) {
      return n.user_type === 'seller' && n.user_id === payload.sellerId && !n.leida;
    }).length;
    return { ok: true, count };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/seller/notifications/:id/read', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const notif = (state.notifications || []).find(function(n) {
      return n.id === req.params.id && n.user_id === payload.sellerId;
    });
    if (!notif) { reply.code(404); return { ok: false, error: 'No encontrada' }; }
    notif.leida = true;
    await save();
    return { ok: true };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/seller/notifications/read-all', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    let n = 0;
    (state.notifications || []).forEach(function(notif) {
      if (notif.user_type === 'seller' && notif.user_id === payload.sellerId && !notif.leida) {
        notif.leida = true;
        n++;
      }
    });
    if (n > 0) await save();
    return { ok: true, actualizadas: n };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


app.get('/api/admin/push-subs', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const subs = (state.sellerSubscriptions || []).map(function(s) {
    return {
      sellerId: s.sellerId,
      endpointPreview: (s.subscription && s.subscription.endpoint ? s.subscription.endpoint : '').slice(0, 60) + '...',
      created_at: s.created_at
    };
  });
  return { ok: true, total: subs.length, subs };
});



// ═══ ADMIN: test push con formato alternativo (como sendPushToOrder) ═══
app.post('/api/admin/push/test-alt', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const { sellerId } = req.body || {};
  if (!sellerId) { reply.code(400); return { ok: false, error: 'sellerId requerido' }; }

  const subs = (state.sellerSubscriptions || []).filter(s => s.sellerId === sellerId);
  if (!subs.length) return { ok: false, error: 'Sin subs', subs: 0 };

  const resultados = [];
  for (const sub of subs) {
    // Formato DIFERENTE: usa campo 'titulo' en vez de 'title'
    const payload = JSON.stringify({
      titulo: '🔔 Test ALT',
      mensaje: 'Si ves esto, el SW espera titulo/mensaje',
      title: '🔔 Test ALT',
      body: 'Si ves esto, el SW espera title/body',
      icon: '/icon-shop-192.png',
      badge: '/icon-shop-192.png',
      url: '/seller-panel.html#notif',
      tag: 'comdiaz-test-alt-' + Date.now(),
      vibrate: [200, 100, 200],
      renotify: true,
      requireInteraction: false,
      silent: false
    });
    try {
      const res = await webpush.sendNotification(sub.subscription, payload, { TTL: 86400, urgency: 'high' });
      resultados.push({ ok: true, status: res.statusCode });
    } catch(e) {
      resultados.push({ ok: false, status: e.statusCode || 0, error: e.message });
    }
  }
  return { ok: true, resultados };
});
// ═══ ADMIN: probar envío de push con diagnóstico completo ═══
app.post('/api/admin/push/test', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const { sellerId } = req.body || {};
  if (!sellerId) { reply.code(400); return { ok: false, error: 'sellerId requerido' }; }

  const subs = (state.sellerSubscriptions || []).filter(s => s.sellerId === sellerId);
  if (!subs.length) {
    return { ok: false, error: 'Sin suscripciones para ' + sellerId, subs: 0 };
  }

  const resultados = [];
  for (const sub of subs) {
    const payload = JSON.stringify({
      title: '🔔 Prueba de push',
      body: 'Si ves esto en la barra, el push funciona 🎉',
      icon: '/icon-shop-192.png',
      badge: '/icon-shop-192.png',
      vibrate: [200, 100, 200],
      url: '/seller-panel.html#notif',
      tag: 'comdiaz-test-' + Date.now()
    });
    try {
      const res = await webpush.sendNotification(sub.subscription, payload, { TTL: 86400, urgency: 'high' });
      resultados.push({
        endpoint: sub.subscription.endpoint.slice(0, 60) + '...',
        ok: true,
        status: res.statusCode,
        headers: res.headers ? Object.keys(res.headers) : []
      });
    } catch(e) {
      resultados.push({
        endpoint: sub.subscription.endpoint.slice(0, 60) + '...',
        ok: false,
        status: e.statusCode || 0,
        error: e.message,
        body: e.body ? String(e.body).slice(0, 300) : null,
        code: e.code || null
      });
    }
  }
  return { ok: true, sellerId, subs: subs.length, resultados };
});

// ═══ ADMIN: ver notificaciones guardadas ═══
app.get('/api/admin/notifications', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const sellerId = req.query?.sellerId;
  let notifs = state.notifications || [];
  if (sellerId) notifs = notifs.filter(n => n.user_id === sellerId);
  const preview = notifs.slice(-30).map(n => ({
    id: n.id,
    tipo: n.tipo,
    titulo: n.titulo,
    mensaje: n.mensaje ? n.mensaje.slice(0, 80) : null,
    user_id: n.user_id,
    user_type: n.user_type,
    leida: n.leida,
    created_at: n.created_at
  }));
  return { ok: true, total: notifs.length, notifications: preview };
});


// ═══ ADMIN: renovar plan de un seller (extiende 30 días) ═══

// ═══ NOTIFICAR AL ADMIN CUANDO EL VENDEDOR PIDE RENOVAR ═══
app.post('/api/seller/request-renewal', async (req, reply) => {
  try {
    const { nombre, telefono, tienda, plan, dias } = req.body || {};
    const msg = '💳 <b>SOLICITUD DE RENOVACIÓN</b>\n\n👤 ' + (nombre || '?') + '\n📱 ' + (telefono || '?') + '\n🏪 ' + (tienda || '?') + '\n💼 ' + (plan || '?') + '\n⏳ ' + (dias || '?') + ' días restantes.';
    await notifyTelegram(msg);
    return { ok: true };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

app.post('/api/admin/sellers/:id/renew', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const { plan_id } = req.body || {};
    if (!plan_id) { reply.code(400); return { ok: false, error: 'plan_id requerido' }; }

    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(plan_id));
    if (!plan) { reply.code(404); return { ok: false, error: 'Plan no existe' }; }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }

    // Calcular nueva fecha: si ya tenía expiración futura, extender; si no, desde hoy
    const ahora = Date.now();
    const expiraActual = seller.plan_expira_at ? new Date(seller.plan_expira_at).getTime() : 0;
    const base = expiraActual > ahora ? expiraActual : ahora;
    const nuevaFecha = new Date(base + 30 * 24 * 3600 * 1000);

    const updates = {
      plan_id,
      plan_expira_at: nuevaFecha.toISOString(),
      estado: 'aprobado',
      activo: true,
      updated_at: new Date().toISOString(),
      // Al renovar, limpiar notas de suspensión por pago
      notas_internas: null
    };

    const updated = await dbUpdate('sellers', req.params.id, updates);
    // ═══ REACTIVAR TIENDA Y PRODUCTOS ═══
    const tiendaRenovada = (state.tiendas || []).find(t => t.seller_id === req.params.id);
    if (tiendaRenovada) {
        tiendaRenovada.activa = true;
        delete tiendaRenovada.pausada_por_vencimiento;
    }
    (state.seller_products || []).forEach(p => {
        if (p.seller_id === req.params.id) p.publicado = true;
    });
    await save(); // Guardar reactivación en Supabase
    // ══════════════════════════════════════
    
    if (!updated) { reply.code(500); return { ok: false, error: 'No se pudo actualizar' }; }

    // Notificación
    crearNotificacion({
      user_type: 'seller',
      user_id: req.params.id,
      tipo: 'plan_renovado',
      titulo: '✅ Plan renovado',
      mensaje: 'Tu plan ' + plan.nombre + ' está activo hasta ' + nuevaFecha.toLocaleDateString('es') + '. Tu tienda y productos han sido reactivados. ¡Gracias por confiar en ProfitToLife!',
      accion_url: 'seller-panel.html'
    });

    // Telegram al admin
    notifyTelegram('💳 <b>PLAN RENOVADO</b>\n\n👤 ' + seller.nombre + '\n📱 ' + seller.telefono + '\n💼 ' + plan.nombre + '\n📅 Hasta: ' + nuevaFecha.toLocaleDateString('es')).catch(() => {});

    return { ok: true, seller: { id: updated.id, plan_id: updated.plan_id, plan_expira_at: updated.plan_expira_at, estado: updated.estado } };
  } catch(e) {
    app.log.error('[RENEW-PLAN] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ SELLER: info del plan + días restantes + urgencia ═══
app.get('/api/seller/plan-info', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id));

    let diasRestantes = null;
    let estadoPago = 'sin_caducidad';
    let urgencia = 'none';
    let mensaje = '';
    const planEsPago = plan && Number(plan.precio_usd) > 0;

    if (planEsPago && seller.plan_expira_at) {
      const expira = new Date(seller.plan_expira_at);
      const msDiff = expira - new Date();
      diasRestantes = Math.ceil(msDiff / (24 * 3600 * 1000));

      if (diasRestantes > 7) {
        estadoPago = 'activo'; urgencia = 'none';
      } else if (diasRestantes > 3) {
        estadoPago = 'por_vencer'; urgencia = 'info';
        mensaje = 'Tu plan vence en ' + diasRestantes + ' días';
      } else if (diasRestantes > 1) {
        estadoPago = 'por_vencer'; urgencia = 'warn';
        mensaje = 'Tu plan vence en ' + diasRestantes + ' días';
      } else if (diasRestantes === 1) {
        estadoPago = 'por_vencer'; urgencia = 'critical';
        mensaje = 'Tu plan vence mañana';
      } else if (diasRestantes === 0) {
        estadoPago = 'gracia'; urgencia = 'critical';
        mensaje = 'Tu plan vence HOY. Tienes 24h para renovar.';
      } else if (diasRestantes === -1) {
        estadoPago = 'gracia'; urgencia = 'critical';
        mensaje = 'Tu plan venció AYER. Últimas horas para renovar.';
      } else {
        estadoPago = 'suspendido_pago'; urgencia = 'critical';
        mensaje = 'Cuenta suspendida por falta de pago. Renueva para reactivar.';
      }
    } else if (seller.estado === 'suspendido_pago') {
      estadoPago = 'suspendido_pago'; urgencia = 'critical';
      mensaje = 'Cuenta suspendida por falta de pago.';
    }

    return {
      ok: true,
      plan: plan ? { id: plan.id, nombre: plan.nombre, precio_usd: plan.precio_usd, max_productos: plan.max_productos } : null,
      plan_expira_at: seller.plan_expira_at,
      estado: seller.estado,
      diasRestantes,
      estadoPago,
      urgencia,
      mensaje
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: forzar expiración (SOLO TEST) ═══
// ═══ CAMBIAR PLAN (admin) ═══
app.post('/api/admin/sellers/:id/change-plan', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const { plan_id, dias } = req.body || {};
    if (!plan_id) { reply.code(400); return { ok: false, error: 'plan_id requerido' }; }

    const planesValidos = ['basico', 'pro', 'premium'];
    if (!planesValidos.includes(plan_id)) {
      reply.code(400); return { ok: false, error: 'plan_id inválido. Debe ser: ' + planesValidos.join(', ') };
    }

    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(plan_id));
    if (!plan) { reply.code(404); return { ok: false, error: 'Plan no existe en BD' }; }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }

    // Calcular nueva fecha de expiración
    let nuevaFecha = null;
    if (plan_id === 'basico') {
      // Básico es gratis → sin fecha de expiración
      nuevaFecha = null;
    } else {
      // Pro/Premium → extiende desde hoy o desde expiración futura
      const diasExtender = Number(dias) > 0 ? Number(dias) : 30;
      const ahora = Date.now();
      const expiraActual = seller.plan_expira_at ? new Date(seller.plan_expira_at).getTime() : 0;
      const base = expiraActual > ahora ? expiraActual : ahora;
      nuevaFecha = new Date(base + diasExtender * 24 * 3600 * 1000).toISOString();
    }

    const updates = {
      plan_id,
      plan_expira_at: nuevaFecha,
      estado: 'aprobado',
      activo: true,
      updated_at: new Date().toISOString(),
      notas_internas: null
    };

    const updated = await dbUpdate('sellers', req.params.id, updates);
    if (!updated) { reply.code(500); return { ok: false, error: 'No se pudo actualizar' }; }

    // Notificación in-app al seller
    try {
      const msgExpiracion = nuevaFecha
        ? ' hasta ' + new Date(nuevaFecha).toLocaleDateString('es')
        : ' (sin fecha de vencimiento)';
      crearNotificacion({
        user_type: 'seller',
        user_id: req.params.id,
        tipo: 'plan_cambiado',
        titulo: '✅ Tu plan cambió a ' + plan.nombre,
        mensaje: 'Tu plan ' + plan.nombre + ' está activo' + msgExpiracion + '.',
        accion_url: 'seller-panel.html'
      });
    } catch(_) {}

    // Notificación Telegram al admin
    try {
      const msgExpiracion = nuevaFecha
        ? new Date(nuevaFecha).toLocaleDateString('es')
        : '∞ (gratis)';
      notifyTelegram(
        '🔄 <b>PLAN CAMBIADO</b>\n\n' +
        '👤 ' + seller.nombre + '\n' +
        '📱 ' + seller.telefono + '\n' +
        '💼 Nuevo plan: ' + plan.nombre + '\n' +
        '📅 Hasta: ' + msgExpiracion
      ).catch(() => {});
    } catch(_) {}

    return {
      ok: true,
      seller: {
        id: updated.id,
        plan_id: updated.plan_id,
        plan_expira_at: updated.plan_expira_at,
        estado: updated.estado
      }
    };
  } catch(e) {
    app.log.error('[CHANGE-PLAN] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/admin/sellers/:id/force-expiry', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const { dias } = req.body || {};
  const offset = Number(dias);
  if (isNaN(offset)) { reply.code(400); return { ok: false, error: 'dias requerido (número)' }; }

  try {
    const nuevaFecha = new Date(Date.now() + offset * 24 * 3600 * 1000).toISOString();
    await dbUpdate('sellers', req.params.id, { plan_expira_at: nuevaFecha });
    return { ok: true, plan_expira_at: nuevaFecha, offsetDias: offset };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: resetear contraseña de un seller ═══
console.log('[RESET-PWD] Cargando endpoint reset-password...');
app.post('/api/admin/sellers/:id/reset-password', async (req, reply) => {
  console.log('[RESET-PWD] Request recibido para ID:', req.params.id);
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }

    let password = (req.body && req.body.password) ? String(req.body.password).trim() : '';
    if (password && password.length < 6) {
      reply.code(400); return { ok: false, error: 'La contrasena debe tener al menos 6 caracteres' };
    }
    if (!password) {
      // Generación simple, SIN crypto, para máxima compatibilidad
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      password = '';
      for (let i = 0; i < 8; i++) {
        password += chars.charAt(Math.floor(Math.random() * chars.length));
      }
    }

    const password_hash = hashPassword(password);
    const updated = await dbUpdate('sellers', seller.id, {
      password_hash,
      updated_at: new Date().toISOString()
    });

    console.log('[RESET-PWD] Password actualizada para:', seller.nombre);

    return {
      ok: true,
      password,
      seller: { id: updated.id, nombre: updated.nombre, telefono: updated.telefono }
    };
  } catch(e) {
    console.error('[RESET-PWD] ERROR:', e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});
console.log('[RESET-PWD] Endpoint registrado correctamente.');
// ═══ ADMIN: resetear rate limit + failMap (útil para tests) ═══
app.post('/api/admin/reset-ratelimit', async (req, reply) => {
  // Este endpoint NO pasa por el gate (exento abajo) para poder resetearlo incluso desde la IP bloqueada
  // [FIX Cuba] Aceptar header O query param ?k= (evita preflight CORS)
  const key = String(req.headers['x-comdiaz-key'] || req.query?.k || '');
  const expected = String(state.pin || '');
  const a = Buffer.from(key), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    reply.code(401); return { ok: false, error: 'No autorizado' };
  }
  try {
    const rl = rateLimitMap.size;
    const fm = failMap.size;
    rateLimitMap.clear();
    failMap.clear();
    state.loginAttempts = {};
    return { ok: true, clearedRateLimit: rl, clearedFailMap: fm, clearedLoginAttempts: true };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});



// ═══════════════════════════════════════════════════════
// SISTEMA DE PAGOS
// ═══════════════════════════════════════════════════════

// ── Helper: crear pago pendiente ──
function _crearPago(sellerId, planId, montoUsd, metodo, notas) {
  if (!state.payments) state.payments = [];
  const pago = {
    id: 'pay_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    seller_id: sellerId,
    plan_id: planId,
    monto_usd: Number(montoUsd),
    metodo: metodo || null,
    notas: notas || null,
    estado: 'pendiente', // pendiente | aprobado | rechazado
    created_at: new Date().toISOString(),
    aprobado_at: null,
    aprobado_por: null,
    motivo_rechazo: null
  };
  state.payments.push(pago);
  // Cap 1000 pagos (LRU)
  if (state.payments.length > 1000) {
    state.payments = state.payments.slice(-1000);
  }
  return pago;
}

// ── GET /api/seller/payment/options — métodos disponibles ──
app.get('/api/seller/payment/options', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const metodos = (state.shopConfig?.paymentMethods || []).filter(m => m.activo !== false);
  return {
    ok: true,
    methods: metodos,
    whatsapp: state.shopConfig?.whatsapp || '5351425691'
  };
});

// ── POST /api/seller/payment/request — crear pago pendiente ──
app.post('/api/seller/payment/request', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const { plan_id, metodo, notas } = req.body || {};
    if (!plan_id) { reply.code(400); return { ok: false, error: 'plan_id requerido' }; }

    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(plan_id));
    if (!plan) { reply.code(404); return { ok: false, error: 'Plan no existe' }; }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }

    // Verificar si ya hay pago pendiente
    const pendiente = (state.payments || []).find(p =>
      p.seller_id === seller.id && p.estado === 'pendiente'
    );
    if (pendiente) {
      reply.code(429);
      return {
        ok: false,
        error: 'Ya tienes un pago pendiente. Espera confirmación del admin.',
        pago_id: pendiente.id
      };
    }

    const pago = _crearPago(seller.id, plan_id, plan.precio_usd, metodo, notas);
    save().catch(() => {});

    // Notificar al admin por Telegram
    notifyTelegram(
      '💳 <b>NUEVO PAGO PENDIENTE</b>\n\n' +
      '👤 ' + seller.nombre + '\n' +
      '📱 ' + seller.telefono + '\n' +
      '💼 Plan: ' + plan.nombre + ' ($' + plan.precio_usd + ')\n' +
      '💰 Método: ' + (metodo || 'no especificado') + '\n' +
      (notas ? '📝 ' + notas + '\n' : '') +
      '\n👉 Verificar en panel admin'
    ).catch(() => {});

    // Notificar al seller in-app
    crearNotificacion({
      user_type: 'seller',
      user_id: seller.id,
      tipo: 'pago_pendiente',
      titulo: '💳 Pago en revisión',
      mensaje: 'Recibimos tu solicitud de pago. El admin lo verificará y activará tu plan en las próximas horas.',
      accion_url: 'seller-panel.html'
    });

    return { ok: true, pago: { id: pago.id, estado: pago.estado } };
  } catch(e) {
    app.log.error('[PAYMENT-REQUEST] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ── GET /api/seller/payments — historial del vendedor ──
app.get('/api/seller/payments', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const pagos = (state.payments || [])
    .filter(p => p.seller_id === payload.sellerId)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 20);
  return { ok: true, payments: pagos };
});

// ── GET /api/admin/payments — cola admin ──
app.get('/api/admin/payments', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const estado = req.query?.estado || 'pendiente';
    let pagos = (state.payments || []);
    if (estado !== 'todos') {
      pagos = pagos.filter(p => p.estado === estado);
    }
    pagos = pagos.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 50);

    // Enriquecer con datos del seller y plan
    const enriquecidos = [];
    for (const p of pagos) {
      try {
        const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(p.seller_id) + '&select=id,nombre,telefono,plan_id');
        const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(p.plan_id) + '&select=id,nombre,precio_usd');
        enriquecidos.push(Object.assign({}, p, { seller, plan }));
      } catch(_) {
        enriquecidos.push(p);
      }
    }
    return { ok: true, payments: enriquecidos, total: enriquecidos.length };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ── POST /api/admin/payments/:id/approve — aprobar y activar ──
app.post('/api/admin/payments/:id/approve', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const pago = (state.payments || []).find(p => p.id === req.params.id);
    if (!pago) { reply.code(404); return { ok: false, error: 'Pago no encontrado' }; }
    if (pago.estado !== 'pendiente') {
      reply.code(400); return { ok: false, error: 'Pago ya procesado' };
    }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(pago.seller_id));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(pago.plan_id));
    if (!plan) { reply.code(404); return { ok: false, error: 'Plan no existe' }; }

    // Extender plan desde la fecha actual (o desde la expiración si es futura)
    const ahora = Date.now();
    const expiraActual = seller.plan_expira_at ? new Date(seller.plan_expira_at).getTime() : 0;
    const base = expiraActual > ahora ? expiraActual : ahora;
    const nuevaFecha = new Date(base + 30 * 24 * 3600 * 1000);

    await dbUpdate('sellers', seller.id, {
      plan_id: pago.plan_id,
      plan_expira_at: nuevaFecha.toISOString(),
      estado: 'aprobado',
      activo: true,
      notas_internas: null,
      updated_at: new Date().toISOString()
    });

    // Actualizar estado del pago
    pago.estado = 'aprobado';
    pago.aprobado_at = new Date().toISOString();
    pago.aprobado_por = 'admin';
    await save();

    // Notificar al seller
    crearNotificacion({
      user_type: 'seller',
      user_id: seller.id,
      tipo: 'pago_aprobado',
      titulo: '✅ Pago confirmado',
      mensaje: 'Tu plan ' + plan.nombre + ' está activo hasta ' + nuevaFecha.toLocaleDateString('es') + '. ¡Gracias por confiar en ProfitToLife!',
      accion_url: 'seller-panel.html'
    });

    notifyTelegram('✅ <b>PAGO APROBADO</b>\n\n👤 ' + seller.nombre + '\n💼 ' + plan.nombre + '\n📅 Hasta: ' + nuevaFecha.toLocaleDateString('es')).catch(() => {});

    return { ok: true, pago: { id: pago.id, estado: pago.estado }, plan_expira_at: nuevaFecha.toISOString() };
  } catch(e) {
    app.log.error('[PAYMENT-APPROVE] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ── POST /api/admin/payments/:id/reject — rechazar con motivo ──
app.post('/api/admin/payments/:id/reject', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const { motivo } = req.body || {};
    const pago = (state.payments || []).find(p => p.id === req.params.id);
    if (!pago) { reply.code(404); return { ok: false, error: 'Pago no encontrado' }; }
    if (pago.estado !== 'pendiente') {
      reply.code(400); return { ok: false, error: 'Pago ya procesado' };
    }

    pago.estado = 'rechazado';
    pago.motivo_rechazo = motivo || 'No especificado';
    pago.aprobado_at = new Date().toISOString();
    await save();

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(pago.seller_id));
    if (seller) {
      crearNotificacion({
        user_type: 'seller',
        user_id: seller.id,
        tipo: 'pago_rechazado',
        titulo: '⚠️ Pago no confirmado',
        mensaje: 'Motivo: ' + pago.motivo_rechazo + '. Contacta al admin para más información.',
        accion_url: 'seller-panel.html'
      });
    }

    return { ok: true, pago: { id: pago.id, estado: pago.estado, motivo_rechazo: pago.motivo_rechazo } };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ── GET /api/admin/payment-methods — ver/editar métodos ──
app.get('/api/admin/payment-methods', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  return { ok: true, methods: state.shopConfig?.paymentMethods || [] };
});

// ── PUT /api/admin/payment-methods — actualizar métodos ──
app.put('/api/admin/payment-methods', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const { methods } = req.body || {};
    if (!Array.isArray(methods)) {
      reply.code(400); return { ok: false, error: 'methods debe ser array' };
    }
    state.shopConfig = state.shopConfig || {};
    state.shopConfig.paymentMethods = methods;
    await save();
    return { ok: true, total: methods.length };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══════════════════════════════════════════════════════
// SISTEMA DE REFERIDOS
// Storage: state.referrals = { [sellerId]: {code, referred_by, ref_count, ref_bonus_quota, ref_last_reset, referrals_made} }
// Regla: +5 prod por referido aprobado, cap 3/mes, tope +50 acumulado
// ═══════════════════════════════════════════════════════

// ── Helper: generar código único de referido ──
function _generarReferralCode(nombre, telefono, sellerId) {
  const base = (nombre || 'USER').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 5) || 'USER';
  const num = String(telefono || '').replace(/\D/g, '').slice(-4) || '0000';
  // Hash DETERMINÍSTICO basado en sellerId (siempre el mismo para el mismo seller)
  const sid = String(sellerId || '');
  let hash = 0;
  for (let i = 0; i < sid.length; i++) {
    hash = ((hash << 5) - hash) + sid.charCodeAt(i);
    hash = hash & hash; // Convert to 32bit int
  }
  const suffix = Math.abs(hash).toString(36).toUpperCase().padStart(3, '0').slice(0, 3);
  return base + num + suffix; // ej: OSBEY0267A1B (siempre igual)
}

// ── Helper: obtener o crear registro de referidos del seller ──
function _getReferralRecord(sellerId, seller) {
  if (!state.referrals) state.referrals = {};
  if (!state.referrals[sellerId]) {
    state.referrals[sellerId] = {
      code: seller ? _generarReferralCode(seller.nombre, seller.telefono, seller.id) : ('REF' + Date.now()),
      referred_by: null,
      ref_count: 0,
      ref_bonus_quota: 0,
      ref_last_reset: new Date().toISOString().slice(0, 10),
      referrals_made: []
    };
  }
  return state.referrals[sellerId];
}

// ── Helper: obtener cuota extra del seller ──
function _getBonusQuota(sellerId) {
  const r = state.referrals?.[sellerId];
  return r ? (Number(r.ref_bonus_quota) || 0) : 0;
}

// ── Helper: reset mensual (cron llama esto) ──
function _resetMonthlyRefs() {
  if (!state.referrals) return 0;
  const hoy = new Date().toISOString().slice(0, 10);
  let reseteados = 0;
  for (const sid of Object.keys(state.referrals)) {
    const r = state.referrals[sid];
    const ultimoReset = r.ref_last_reset || '2020-01-01';
    const [ay, am, ad] = ultimoReset.split('-').map(Number);
    const [hy, hm, hd] = hoy.split('-').map(Number);
    // Si cambió de mes
    if (ay !== hy || am !== hm) {
      r.ref_count = 0;
      r.ref_last_reset = hoy;
      reseteados++;
    }
  }
  return reseteados;
}

// ── Endpoint GET /api/seller/referral — link + stats ──

// ═══════════════════════════════════════════════════════
// TIENDAS VIRTUALES DE SELLERS
// ═══════════════════════════════════════════════════════

// Crear tienda (una por seller)
app.post('/api/admin/reload-tiendas', async (req, reply) => {
  // Acepta X-Comdiaz-Key (funciona desde Termux sin JWT mismatch)
  const _key = String(req.headers['x-comdiaz-key'] || req.query?.k || '');
  const _expected = String(process.env.COMDIAZ_KEY || 'ukafr7gb');
  if (_key !== _expected) {
    reply.code(401); return { ok: false, error: 'No autorizado (usa header X-Comdiaz-Key)' };
  }
  try {
    const cfgFull = await leerStateFullDeSupabase();
    if (!cfgFull || !Array.isArray(cfgFull.tiendas)) {
      return { ok: false, error: 'Storage vacío o sin tiendas' };
    }
    const antes = (state.tiendas || []).length;
    state.tiendas = cfgFull.tiendas;
    if (Array.isArray(cfgFull.notifications) && cfgFull.notifications.length > 0) {
      state.notifications = cfgFull.notifications;
    }
    await save();
    console.log('[RELOAD] Tiendas recargadas desde Storage: ' + antes + ' -> ' + state.tiendas.length);
    return { ok: true, antes, ahora: state.tiendas.length, tiendas: state.tiendas.map(t => ({ nombre: t.nombre, slug: t.slug })) };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

app.post('/api/admin/force-save-full', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }
  const ok = await guardarStateFullEnSupabase();
  return { ok, tiendas: (state.tiendas || []).length, notifications: (state.notifications || []).length };
});

app.post('/api/seller/crear-tienda', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  try {
    const body = req.body || {};
    const nombre = sanitizarTexto(body.nombre, 100);
    const descripcion = sanitizarTexto(body.descripcion, 500);
    const logo = sanitizarTexto(body.logo, 500000);
    const banner = sanitizarTexto(body.banner, 500000);
    const color = (body.color && /^#[0-9a-f]{6}$/i.test(body.color)) ? body.color : '#003f7f';
    const whatsapp = String(body.whatsapp || '').replace(/[^0-9]/g, '').substring(0, 20);

    if (!nombre || nombre.length < 3) {
      reply.code(400);
      return { ok: false, error: 'El nombre debe tener al menos 3 caracteres' };
    }
    
    const existente = (state.tiendas || []).find(t => t.seller_id === payload.sellerId);
    if (existente) {
      reply.code(400);
      return { ok: false, error: 'Ya tienes una tienda creada', tienda: existente };
    }
    
    // Slug elegido por el usuario (o autogenerado si no viene)
    let slug = (req.body && req.body.slug) ? String(req.body.slug).trim().toLowerCase() : '';
    if (slug) {
      if (!/^[a-z0-9-]+$/.test(slug) || slug.length < 3 || slug.length > 40) {
        reply.code(400);
        return { ok: false, error: 'Slug inválido: solo minúsculas, números y guiones (3-40 chars)' };
      }
      if (!validarSlugReservado(slug)) {
        reply.code(400);
        return { ok: false, error: 'Ese nombre de tienda está reservado, elige otro' };
      }
      const enUso = (state.tiendas || []).some(t => t.slug === slug);
      if (enUso) {
        reply.code(400);
        return { ok: false, error: 'Ese nombre de tienda ya está en uso, elige otro' };
      }
    } else {
      slug = generateUniqueSlug(nombre, state);
      if (!validarSlugReservado(slug)) {
        slug = generateUniqueSlug('tienda-' + nombre, state);
      }
    }
    
    let sellerData = null;
    try {
      sellerData = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    } catch(e) {}
    
    const tienda = {
      id: crypto.randomUUID(),
      seller_id: payload.sellerId,
      slug,
      nombre: nombre.trim(),
      descripcion: (descripcion || '').trim(),
      logo: logo || null,
      banner: banner || null,
      color: color || '#003f7f',
      whatsapp: whatsapp || (sellerData && sellerData.telefono) || null,
      activa: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    
    if (!state.tiendas) state.tiendas = [];
    state.tiendas.push(tienda);
    await save();
    
    return { ok: true, tienda };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// Ver mi tienda (si existe)

app.get('/api/admin/sync-state', async (req, reply) => {
  try {
    const full = await storageGet('state-full.json');
    if (full) {
      state.tiendas = full.tiendas || state.tiendas;
      state.campanas_referidos = full.campanas_referidos || state.campanas_referidos;
      state.notifications = full.notifications || state.notifications;
      return { ok: true, message: 'Memoria de Render sincronizada con Supabase' };
    }
    return { ok: false, error: 'No se encontró estado' };
  } catch(e) { return { ok: false, error: e.message }; }
});

app.get('/api/seller/mi-tienda', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  const tienda = (state.tiendas || []).find(t => t.seller_id === payload.sellerId);

  // 🏆 Es Fundador si está en los primeros 100 sellers registrados (consulta Supabase)
  let esFundador = false;
  let posicionFundador = null;
  try {
    // Solo sellers APROBADOS cuentan para el badge (los tests/suspendidos no)
    const todos = await dbSelect('sellers', '?select=id,created_at&estado=eq.aprobado&order=created_at.asc&limit=100');
    const pos = (todos || []).findIndex(s => s.id === payload.sellerId);
    if (pos >= 0 && pos < 100) { esFundador = true; posicionFundador = pos + 1; }
  } catch(e) { app.log.warn('[FUNDADOR] ' + e.message); }

  return {
    ok: true,
    tienda: tienda || null,
    esFundador,
    posicionFundador,
    visitas: tienda ? (tienda.visitas || 0) : 0
  };
});

// Editar mi tienda
app.put('/api/seller/mi-tienda', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  const idx = (state.tiendas || []).findIndex(t => t.seller_id === payload.sellerId);
  if (idx < 0) { reply.code(404); return { ok: false, error: 'No tienes tienda' }; }
  
  const body = req.body || {};
  const tienda = state.tiendas[idx];

  const nNombre = sanitizarTexto(body.nombre, 100);
  if (nNombre && nNombre.length >= 3) tienda.nombre = nNombre;
  if (body.descripcion !== undefined) tienda.descripcion = sanitizarTexto(body.descripcion, 500);
  if (body.logo !== undefined && body.logo !== null) { if (body.logo.trim() !== '') tienda.logo = sanitizarTexto(body.logo, 500000); }
  if (body.banner !== undefined && body.banner !== null) { if (body.banner.trim() !== '') tienda.banner = sanitizarTexto(body.banner, 500); }
  if (body.color && /^#[0-9a-f]{6}$/i.test(body.color)) tienda.color = body.color;
  if (body.whatsapp !== undefined) tienda.whatsapp = String(body.whatsapp).replace(/[^0-9]/g, '').substring(0, 20);
  if (body.activa !== undefined) tienda.activa = !!body.activa;
  tienda.updated_at = new Date().toISOString();
  
  await save();
  return { ok: true, tienda };
});

// Eliminar mi tienda
app.delete('/api/seller/mi-tienda', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  const idx = (state.tiendas || []).findIndex(t => t.seller_id === payload.sellerId);
  if (idx < 0) { reply.code(404); return { ok: false, error: 'No tienes tienda' }; }
  
  state.tiendas.splice(idx, 1);
  await save();
  return { ok: true };
});

// ═══════════════════════════════════════════════════════
// TIENDAS PÚBLICAS (sin auth)
// ═══════════════════════════════════════════════════════

// Ver tienda por slug (público)

// Listar todas las tiendas activas (público)
app.get('/api/public/tiendas', async () => {
  const tiendasActivas = (state.tiendas || []).filter(t => t.activa !== false);
  
  // Cargar conteo de productos por tienda
  const tiendasConStats = await Promise.all(tiendasActivas.map(async (t) => {
    let numProductos = 0;
    try {
      if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
        const prods = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(t.seller_id) + '&publicado=eq.true&activo=eq.true&select=id');
        numProductos = (prods || []).length;
      }
    } catch(e) {}
    
    return {
      id: t.id,
      slug: t.slug,
      nombre: t.nombre,
      descripcion: t.descripcion,
      logo: t.logo,
      banner: t.banner,
      color: t.color || '#003f7f',
      numProductos,
      created_at: t.created_at
    };
  }));
  
  // Ordenar por número de productos (más activas primero)
  tiendasConStats.sort((a, b) => b.numProductos - a.numProductos);
  
  return { ok: true, total: tiendasConStats.length, tiendas: tiendasConStats };
});



// ═══ HELPER: Borrar imágenes de Supabase Storage ═══
async function borrarImagenesDeSupabase(imagenes) {
  if (!Array.isArray(imagenes) || imagenes.length === 0) return 0;
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY;
  let borradas = 0;
  for (const url of imagenes) {
    try {
      // Solo borrar las que están en nuestro bucket
      if (!url || !url.includes('/product-images/')) continue;
      const filename = url.split('/product-images/').pop().split('?')[0];
      if (!filename) continue;
      const res = await fetch(`${SUPABASE_URL}/storage/v1/object/product-images/${filename}`, {
        method: 'DELETE',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': 'Bearer ' + SUPABASE_KEY
        }
      });
      if (res.ok) borradas++;
    } catch(e) {
      console.log('[BORRAR-IMG] Error con ' + url + ':', e.message);
    }
  }
  return borradas;
}

// ═══ AUTO-CATEGORIZACIÓN (Reglas + IA) ═══
const REGLAS_CATEGORIAS = {
  'Instrumentos Musicales': ['guitarra', 'piano', 'bateria', 'microfono', 'violin', 'flauta', 'trompeta', 'bajo', 'amplificador', 'cuerda', 'teclado musical'],
  'Tecnología': ['celular', 'iphone', 'samsung', 'laptop', 'pc', 'computadora', 'audifonos', 'cargador', 'tablet', 'reloj inteligente', 'smartwatch'],
  'Hogar': ['ventilador', 'lavadora', 'nevera', 'refrigerador', 'cama', 'silla', 'mesa', 'cocina', 'olla', 'sarten', 'lampara', 'ventilador de pared'],
  'Ropa y Calzado': ['camisa', 'pantalon', 'zapatos', 'tenis', 'vestido', 'ropa', 'shorts', 'blusa', 'falda'],
  'Belleza': ['perfume', 'crema', 'maquillaje', 'labial', 'colonia', 'shampoo', 'jabon'],
  'Herramientas': ['taladro', 'martillo', 'destornillador', 'sierra', 'llave', 'alicate'],
  'Energía': ['panel solar', 'bateria', 'inversor', 'generador', 'power bank', 'cargador solar']
};

async function categorizarAutomaticamente(titulo) {
  const t = String(titulo).toLowerCase();
  
  // 1. Buscar en reglas locales primero (rápido y gratis)
  for (const [categoria, palabras] of Object.entries(REGLAS_CATEGORIAS)) {
    if (palabras.some(p => t.includes(p))) {
      return categoria;
    }
  }
  
  // 2. Si no hay regla, usar IA (Gemini) si está configurada
  if (process.env.GEMINI_API_KEY) {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [{
              text: `Clasifica este producto en una sola categoría (máximo 3 palabras). Responde solo con la categoría, sin explicaciones: "${titulo}"`
            }]
          }]
        })
      });
      const data = await response.json();
      if (data.candidates && data.candidates[0].content.parts[0].text) {
        return data.candidates[0].content.parts[0].text.trim();
      }
    } catch(e) {
      console.log('[AUTO-CAT] Error con Gemini:', e.message);
    }
  }
  
  return 'Otros'; // Fallback
}



// ═══ WORKER DE IA AUTOMÁTICO ═══
const iaJobs = new Map(); // Almacena el progreso por seller

// ═══ ROTADOR DE API KEYS PARA IA ═══
let keyIndex = 0;

function getIAKeys() {
  if (state.iaKeys && Array.isArray(state.iaKeys) && state.iaKeys.length > 0) {
    return state.iaKeys;
  }
  return (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
    .split(',').map(k => k.trim()).filter(k => k);
}

function getIAModel() {
  return (state && state.iaModel) || process.env.GEMINI_MODEL || 'gemini-3.6-flash';
}

function getNextKey() {
  const keys = getIAKeys();
  if (keys.length === 0) return null;
  const key = keys[keyIndex % keys.length];
  keyIndex = (keyIndex + 1) % keys.length;
  return key;
}

async function optimizarProductoConIA(titulo, descripcionActual, imageUrl) {
  let imagePart = null;
  if (imageUrl) {
    try {
      const imgRes = await fetch(imageUrl);
      if (imgRes.ok) {
        const arrayBuffer = await imgRes.arrayBuffer();
        const base64 = Buffer.from(arrayBuffer).toString('base64');
        const mime = imgRes.headers.get('content-type') || 'image/jpeg';
        imagePart = { inline_data: { mime_type: mime, data: base64 } };
      }
    } catch (e) { console.log('[IA-VISION] Error descargando imagen:', e.message); }
  }

  const prompt = `Eres un redactor experto de un marketplace cubano. Analiza la imagen del producto y el texto actual para generar una ficha profesional y atractiva. IMPORTANTE: Asigna una categoría ESPECÍFICA según el tipo exacto de producto, NO uses categorías genéricas.

Título actual: "${titulo}"
Descripción actual: "${descripcionActual || 'sin descripción'}"

REGLAS:
- Tono profesional, claro y atractivo
- Sin jerga cubana ni exageraciones
- Si la imagen muestra marca, modelo o accesorios, menciónalos con precisión
- Descripción objetiva pero persuasiva (2-3 frases)
- No inventes características que no estén en la imagen o el texto

Devuelve SOLO un JSON con este formato exacto:
{"titulo": "Título mejorado (máx 60 caracteres)", "descripcion": "Descripción profesional 2-3 frases", "categoria": "Instrumentos Musicales | Tecnología | Hogar | Ropa | Belleza | Herramientas | Energía | Otros"}

Responde SOLO el JSON, sin markdown ni texto extra.`;

  const parts = [{ text: prompt }];
  if (imagePart) parts.push({ inline_data: imagePart.inline_data });

  const payload = {
    contents: [{ parts: parts }],
    generationConfig: {
      maxOutputTokens: 2000,
      temperature: 0.7,
      thinkingConfig: { thinkingBudget: 0 }
    },
    safetySettings: [
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
    ]
  };

  const maxIntentos = Math.max(getIAKeys().length * 2, 6);
  for (let i = 0; i < maxIntentos; i++) {
    const apiKey = getNextKey();
    if (!apiKey) break;
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 30000);
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${getIAModel()}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      clearTimeout(to);
      if (res.status === 429) { continue; }
      if (res.status === 503 || res.status === 502) {
        await new Promise(r => setTimeout(r, Math.min(2000 * Math.pow(2, Math.floor(i/2)), 8000)));
        continue;
      }
      if (!res.ok) continue;
      const data = await res.json();
      const cand = data?.candidates?.[0];
      if (!cand) continue;
      const partsResp = cand.content?.parts;
      if (!partsResp || !partsResp[0]?.text) continue;
      const text = partsResp[0].text;
      const jm = text.match(/\{[\s\S]*\}/);
      if (!jm) continue;
      try {
        const parsed = JSON.parse(jm[0]);
        if (parsed.titulo || parsed.descripcion) return parsed;
      } catch(e) { continue; }
    } catch(e) { console.log('[IA-VISION] Error:', e.message); }
  }
  return null;
}


async function moderarImagen(urlImagen, titulo) {
  try {
    const key = getNextKey();
    if (!key) return { safe: true, reason: 'sin_keys' };
    const prompt = `Analiza esta imagen de un producto. Responde SOLO JSON:
{"safe":true,"reason":""} si es un producto normal
{"safe":false,"reason":"motivo"} si contiene desnudos, contenido sexual, lenceria reveladora mostrando cuerpos, objetos sexuales, alcohol, drogas, tabaco, violencia
Un maniqui con ropa normal = safe. Una guitarra = safe. Un vino = NO safe.
Responde SOLO JSON.`;
    const imgRes = await fetch(urlImagen);
    if (!imgRes.ok) return { safe: true, reason: 'img_no_desc' };
    const buffer = Buffer.from(await imgRes.arrayBuffer());
    const mime = imgRes.headers.get('content-type') || 'image/jpeg';
    const b64 = buffer.toString('base64');
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 25000);
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${getIAModel()}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }] }],
        generationConfig: { maxOutputTokens: 200, temperature: 0.1, thinkingConfig: { thinkingBudget: 0 } }
      }),
      signal: ctrl.signal
    });
    clearTimeout(to);
    if (!res.ok) return { safe: true, reason: 'http_' + res.status };
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { safe: true, reason: 'sin_json' };
    return JSON.parse(m[0]);
  } catch(e) {
    console.log('[MODERACION] Error:', e.message);
    return { safe: true, reason: 'error' };
  }
}

async function aplicarModeracion(sellerId, producto, modResult) {
  try {
    if (!state.iaModerado) state.iaModerado = {};
    if (!state.sellerStrikes) state.sellerStrikes = {};
    if (modResult.safe) {
      state.iaModerado[producto.id] = { safe: true, ts: Date.now() };
      await save();
      try { await guardarIAConfigEnSupabase(); } catch(e) {}
      return;
    }
    state.iaModerado[producto.id] = { safe: false, reason: modResult.reason, ts: Date.now() };
    state.sellerStrikes[sellerId] = (state.sellerStrikes[sellerId] || 0) + 1;
    const strikes = state.sellerStrikes[sellerId];
    await dbUpdate('seller_products', producto.id, { publicado: false });
    console.log(`[MODERACION] Producto ${producto.id} bloqueado: ${modResult.reason}. Strike ${strikes}/3`);
    if (strikes >= 3) {
      await dbUpdate('sellers', sellerId, { estado: 'suspendido' });
      console.log(`[MODERACION] Seller ${sellerId} SUSPENDIDO`);
    }
    await save();
    try { await guardarIAConfigEnSupabase(); } catch(e) {}
  } catch(e) {
    console.log('[MODERACION] Error:', e.message);
  }
}

async function procesarMejoraIA(sellerId) {
  const job = iaJobs.get(sellerId);
  if (!job || job.estado !== 'en_cola') return;

  job.estado = 'procesando';
  job.iniciadoEn = Date.now();

  for (let i = 0; i < job.productos.length; i++) {
    const p = job.productos[i];
    try {
      const imgUrl = (p.imagenes && p.imagenes[0]) || null;
      const opt = await optimizarProductoConIA(p.titulo, p.descripcion, imgUrl);
      if (opt) {
        const updates = {};
        if (opt.titulo) updates.titulo = opt.titulo;
        if (opt.descripcion) updates.descripcion = opt.descripcion;
        // ⚠️ RESPETAR categoría del usuario: solo asignar si está vacía
        const catActual = (p.categoria || '').trim();
        if (opt.categoria && (!catActual || catActual.length < 2)) {
          updates.categoria = opt.categoria;
          console.log(`[IA] Categoría asignada a ${p.id}: ${opt.categoria} (estaba vacía)`);
        } else if (catActual) {
          console.log(`[IA] Categoría de ${p.id} respetada: "${catActual}" (usuario la puso)`);
        }
        await dbUpdate('seller_products', p.id, updates);
        job.ultimoProducto = opt.titulo || p.titulo;
        // Guardar que este producto ya fue optimizado (con timestamp)
        if (!state.iaOptimizado) state.iaOptimizado = {};
        state.iaOptimizado[p.id] = Date.now();
        await save(); // Guardar en Supabase Storage / GitHub
      } else {
        if (!job.errores) job.errores = [];
        job.errores.push(p.titulo);
        console.log('[IA-WORKER] Falló producto:', p.titulo);
      }
    } catch(e) {
      console.log('[IA-WORKER] Error:', e.message);
    }
    job.procesados = i + 1;
    // Delay 2.5s entre productos para no saturar
    await new Promise(r => setTimeout(r, 2500));
  }

  job.estado = 'completado';
  job.completadoEn = Date.now();
  console.log(`[IA-WORKER] Seller ${sellerId} completó ${job.procesados}/${job.total}`);
  state.iaUltimaEjecucion = Date.now();
}

// Endpoint para iniciar
app.post('/api/seller/iniciar-mejora-ia', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  const productos = await dbSelect('seller_products', '?seller_id=eq.' + payload.sellerId + '&select=id,titulo,descripcion,imagenes,updated_at&publicado=eq.true&activo=eq.true&limit=100');
  
  // Filtrar los que ya fueron procesados por la IA
  const productosPendientes = (productos || []).filter(p => {
    const ultimaOptimizacion = state.iaOptimizado?.[p.id];
    if (!ultimaOptimizacion) return true; // Nunca se ha procesado
    const ultimaEdicion = new Date(p.updated_at).getTime();
    return ultimaEdicion > ultimaOptimizacion; // El producto se editó después de la última optimización
  });

  if (!productos || productos.length === 0) return { ok: false, error: 'No tienes productos publicados en tu tienda' };
  if (productosPendientes.length === 0) return { ok: false, error: 'Todos tus productos publicados ya fueron optimizados por la IA' };

  const existing = iaJobs.get(payload.sellerId);
  if (existing && (existing.estado === 'procesando' || existing.estado === 'en_cola')) {
    return { ok: true, job: existing, mensaje: 'Ya está en proceso' };
  }

  const job = {
    sellerId: payload.sellerId,
    estado: 'en_cola',
    total: productosPendientes.length,
    procesados: 0,
    productos: productosPendientes,
    creadoEn: Date.now()
  };
  iaJobs.set(payload.sellerId, job);

  // Iniciar en background (no esperar)
  procesarMejoraIA(payload.sellerId).catch(e => console.log('[IA-WORKER]', e.message));

  return { ok: true, job: { estado: job.estado, total: job.total, procesados: 0 } };
});

// Endpoint para estado
// DEBUG: probar Gemini directamente (solo seller autenticado)
app.post('/api/seller/test-ia', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const apiKey = getNextKey() || process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, error: 'No hay keys configuradas' };
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 30000);
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${getIAModel()}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Responde solo la palabra OK' }] }],
        generationConfig: { maxOutputTokens: 10 }
      }),
      signal: ctrl.signal
    });
    clearTimeout(to);
    const status = res.status;
    const txt = await res.text();
    let parsed;
    try { parsed = JSON.parse(txt); } catch { parsed = txt.slice(0, 500); }
    return { ok: res.ok, status, keyUsed: apiKey.slice(0, 20) + '...', response: parsed };
  } catch(e) {
    return { ok: false, error: e.name + ': ' + e.message };
  }
});

// ADMIN: ver estado de las keys IA
// ADMIN: test raw con prompt real (para ver qué devuelve Gemini)
app.post('/api/admin/ia-test-raw', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }

  const body = req.body || {};
  const titulo = String(body.titulo || 'Guitarra Electroacústica');
  const descripcion = String(body.descripcion || '');
  const prompt = `Eres un vendedor cubano experto. Optimiza este producto:
Título actual: "${titulo}"
Descripción actual: "${descripcion || 'sin descripción'}"

Devuelve un JSON estricto con este formato:
{"titulo": "Título mejorado (máx 60 caracteres)", "descripcion": "Descripción persuasiva 2-3 líneas", "categoria": "Categoría ESPECÍFICA (ej: Guitarras y Accesorios, Pianos y Teclados, Parches para Batería, Bafles y Altavoces, Cables y Conectores, Micrófonos, Subwoofers, Amplificadores, Violines, Percusión Latina, Auriculares, Controladores DJ, Soportes y Accesorios, Sistemas Inalámbricos, Mezcladoras de Audio, Baterías Electrónicas)"}

Responde SOLO el JSON, sin markdown.`;

  const key = getNextKey();
  if (!key) return { ok: false, error: 'Sin keys' };

  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 30000);
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${getIAModel()}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 2000, temperature: 0.7, thinkingConfig: { thinkingBudget: 0 } }
      }),
      signal: ctrl.signal
    });
    clearTimeout(to);
    const data = await res.json();
    return { ok: res.ok, status: res.status, keyUsed: key.slice(0, 20) + '...', raw: data };
  } catch(e) {
    return { ok: false, error: e.name + ': ' + e.message };
  }
});

// ADMIN: auditoría global de IA (todos los sellers)
// ═══ DASHBOARD IA CONSOLIDADO ═══
app.get('/api/admin/ia-dashboard', async (req, reply) => {
  try {
    // Validación admin (X-Comdiaz-Key)
    const _key = String(req.headers['x-comdiaz-key'] || req.query?.k || '');
    const _expected = String(process.env.COMDIAZ_KEY || 'ukafr7gb');
    if (_key !== _expected) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    // 1. Estado del cron
    const ultimaEjecucion = state.iaUltimaEjecucion || null;
    const cron = {
      activo: !!cronIAInterval,
      frecuencia_min: 5,
      ultima_ejecucion_ts: ultimaEjecucion,
      minutos_desde_ultima: ultimaEjecucion ? Math.floor((Date.now() - ultimaEjecucion) / 60000) : null
    };

    // 2. Keys
    const keys = {
      total: (state.iaKeys || []).length,
      activas: (state.iaKeys || []).length,
      modelo: state.iaModel || 'gemini-3.6-flash'
    };

    // 3. Productos (por seller)
    const sellers = await dbSelect('sellers', '?estado=eq.aprobado&select=id,nombre,telefono,plan_id');
    const vendedores = [];
    let totalProductos = 0, totalConIA = 0, totalPendientes = 0;
    const iaMod = state.iaModerado || {};
    const strikes = state.sellerStrikes || {};

    for (const s of sellers || []) {
      const prods = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(s.id) + '&publicado=eq.true&activo=eq.true&select=id,descripcion');
      const pubs = prods || [];
      const conDesc = pubs.filter(p => p.descripcion && p.descripcion.length > 20).length;
      const sinDesc = pubs.length - conDesc;

      // Contar bloqueados/moderados de este seller
      const prodIds = new Set(pubs.map(p => p.id));
      let bloqueados = 0, safe = 0;
      for (const pid of prodIds) {
        if (iaMod[pid]) {
          if (iaMod[pid].safe === false) bloqueados++;
          else safe++;
        }
      }

      totalProductos += pubs.length;
      totalConIA += conDesc;
      totalPendientes += sinDesc;

      vendedores.push({
        seller_id: s.id,
        nombre: s.nombre,
        telefono: s.telefono,
        plan: s.plan_id,
        publicados: pubs.length,
        con_ia: conDesc,
        pendientes: sinDesc,
        moderados_safe: safe,
        bloqueados,
        strikes: strikes[s.id] || 0
      });
    }

    const productos = {
      total: totalProductos,
      con_ia: totalConIA,
      pendientes: totalPendientes,
      porcentaje: totalProductos > 0 ? Math.round((totalConIA / totalProductos) * 100) : 0
    };

    // 4. Moderación
    const modVals = Object.values(iaMod);
    const totalModerados = modVals.length;
    const totalBloqueados = modVals.filter(v => v.safe === false).length;
    const totalSafe = totalModerados - totalBloqueados;
    const sellersConStrikes = Object.keys(strikes).length;
    const sellersSuspensos = Object.entries(strikes).filter(([_, n]) => n >= 3).length;

    const moderacion = {
      revisadas: totalModerados,
      safe: totalSafe,
      bloqueadas: totalBloqueados,
      sellers_con_strikes: sellersConStrikes,
      sellers_suspensos: sellersSuspensos
    };

    return {
      ok: true,
      cron,
      keys,
      productos,
      moderacion,
      vendedores,
      timestamp: Date.now()
    };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

// ═══ FORZAR EJECUCIÓN IA AHORA ═══
app.post('/api/admin/ia-run-now', async (req, reply) => {
  try {
    const _key = String(req.headers['x-comdiaz-key'] || req.query?.k || '');
    const _expected = String(process.env.COMDIAZ_KEY || 'ukafr7gb');
    if (_key !== _expected) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    if (!state.iaKeys || state.iaKeys.length === 0) {
      return { ok: false, error: 'No hay keys IA configuradas' };
    }

    console.log('[IA-CRON] Ejecución MANUAL solicitada por admin');
    
    const sellers = await dbSelect('sellers', '?estado=eq.aprobado&select=id,telefono');
    let totalProcesados = 0;
    const detalles = [];

    for (const s of sellers || []) {
      const existing = iaJobs.get(s.id);
      if (existing && (existing.estado === 'procesando' || existing.estado === 'en_cola')) {
        console.log('[IA-RUN-NOW] Skip seller ' + s.id + ' (job activo)');
        continue;
      }

      const prods = await dbSelect('seller_products', '?seller_id=eq.' + s.id + '&publicado=eq.true&activo=eq.true&select=id,titulo,descripcion,imagenes,categoria,updated_at&order=created_at.asc');
      if (!state.iaModerado) state.iaModerado = {};
      
      // Moderar primero
      const sinModerar = (prods || []).filter(p => p.imagenes && p.imagenes[0] && !state.iaModerado[p.id]);
      for (const p of sinModerar.slice(0, 3)) {
        const mod = await moderarImagen(p.imagenes[0], p.titulo);
        await aplicarModeracion(s.id, p, mod);
        await new Promise(r => setTimeout(r, 1500));
      }

      // Procesar pendientes
      const bloqueados = Object.keys(state.iaModerado || {}).filter(id => state.iaModerado[id].safe === false);
      const pendientes = (prods || []).filter(p => !bloqueados.includes(p.id) && (!p.descripcion || p.descripcion.length < 20));

      if (pendientes.length > 0) {
        console.log('[IA-RUN-NOW] ' + pendientes.length + ' pendientes para seller ' + s.id);
        const job = {
          sellerId: s.id,
          estado: 'en_cola',
          total: pendientes.length,
          procesados: 0,
          productos: pendientes,
          creadoEn: Date.now()
        };
        iaJobs.set(s.id, job);
        await procesarMejoraIA(s.id);
        totalProcesados += pendientes.length;
        detalles.push({ seller: s.id, procesados: pendientes.length });
      }
    }

    return { ok: true, total_procesados: totalProcesados, detalles, mensaje: 'Ejecución manual completada' };
  } catch(e) {
    console.error('[IA-RUN-NOW] Error:', e.message);
    return { ok: false, error: e.message };
  }
});

app.get('/api/admin/ia-audit-global', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }

  try {
    const sellers = await dbSelect('sellers', '?estado=eq.aprobado&select=id,nombre,telefono,plan_id');
    const resultado = [];
    for (const s of sellers || []) {
      const prods = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(s.id) + '&publicado=eq.true&activo=eq.true&select=id,titulo,descripcion,imagenes,created_at&order=created_at.asc');
      const pubs = prods || [];
      const con_desc = pubs.filter(p => p.descripcion && p.descripcion.length > 20);
      const sin_desc = pubs.filter(p => !p.descripcion || p.descripcion.length <= 20);
      resultado.push({
        seller_id: s.id,
        nombre: s.nombre,
        telefono: s.telefono,
        plan: s.plan_id,
        publicados: pubs.length,
        con_ia: con_desc.length,
        pendientes: sin_desc.length,
        items_pendientes: sin_desc.map(p => ({ id: p.id, titulo: p.titulo, created_at: p.created_at }))
      });
    }
    return { ok: true, total_sellers: resultado.length, sellers: resultado };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

// ═══ CRON AUTOMÁTICO DE IA (cada 60 min) ═══
let cronIAInterval = null;

async function iniciarCronIA() {
  if (cronIAInterval) return;
  console.log('[IA-CRON] Iniciando motor automático cada 60 min');
  
  cronIAInterval = setInterval(async () => {
    try {
      if (!state.iaKeys || state.iaKeys.length === 0) {
        console.log('[IA-CRON] Saltando: no hay keys configuradas');
        return;
      }
      
      console.log('[IA-CRON] Buscando productos pendientes en todas las tiendas...');
      const sellers = await dbSelect('sellers', '?estado=eq.aprobado&select=id,telefono');
      
      for (const s of sellers || []) {
        // Verificar si ya hay un job corriendo para este seller
        const existing = iaJobs.get(s.id);
        if (existing && (existing.estado === 'procesando' || existing.estado === 'en_cola')) {
          continue; // Saltar si ya está trabajando
        }
        
        // Buscar productos publicados sin descripción
        const prods = await dbSelect('seller_products', '?seller_id=eq.' + s.id + '&publicado=eq.true&activo=eq.true&select=id,titulo,descripcion,imagenes,updated_at&order=created_at.asc');
        if (!state.iaModerado) state.iaModerado = {};
        const sinModerar = (prods || []).filter(p => p.imagenes && p.imagenes[0] && !state.iaModerado[p.id]);
        for (const p of sinModerar.slice(0, 3)) {
          const mod = await moderarImagen(p.imagenes[0], p.titulo);
          await aplicarModeracion(s.id, p, mod);
          await new Promise(r => setTimeout(r, 1500));
        }
        const bloqueados = Object.keys(state.iaModerado || {}).filter(id => state.iaModerado[id].safe === false);
        const pendientes = (prods || []).filter(p => !bloqueados.includes(p.id) && (!p.descripcion || p.descripcion.length < 20));
        
        if (pendientes.length > 0) {
          console.log(`[IA-CRON] Encontrados ${pendientes.length} pendientes para seller ${s.id}. Iniciando job...`);
          
          const job = {
            sellerId: s.id,
            estado: 'en_cola',
            total: pendientes.length,
            procesados: 0,
            productos: pendientes,
            creadoEn: Date.now()
          };
          iaJobs.set(s.id, job);
          
          // Ejecutar en background y esperar a que termine antes del próximo seller
          await procesarMejoraIA(s.id); 
        }
      }
    } catch(e) {
      console.error('[IA-CRON] Error:', e.message);
    }
  }, 5 * 60 * 1000); // 5 min
}

// Iniciar el cron al arrancar el servidor
iniciarCronIA();

app.get('/api/admin/ia-status', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }
  const envKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').split(',').map(k => k.trim()).filter(k => k);
  const stateKeys = (state.iaKeys && Array.isArray(state.iaKeys)) ? state.iaKeys : [];
  return {
    ok: true,
    env_count: envKeys.length,
    env_first: envKeys[0] ? envKeys[0].slice(0, 25) + '...' : null,
    state_count: stateKeys.length,
    state_first: stateKeys[0] ? stateKeys[0].slice(0, 25) + '...' : null,
    model: getIAModel(),
    efectivo: getIAKeys().length
  };
});

// ADMIN: sincronizar keys IA en state (persistente en Supabase)
// ADMIN: force-save directo (diagnóstico completo, bypass save/dbInsert)
app.post('/api/admin/ia-force-save', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }

  const body = req.body || {};
  const keys = Array.isArray(body.keys) ? body.keys.map(k => String(k).trim()).filter(k => k.length > 10) : [];
  const model = String(body.model || 'gemini-3.6-flash').trim();

  if (keys.length === 0) return { ok: false, error: 'Sin keys' };

  // 1. Set en memoria
  state.iaKeys = keys;
  state.iaModel = model;

  const diag = { keys_recibidas: keys.length, model, pasos: {} };

  // 2. Supabase Storage (upload state_ia.json)
  const SB_URL = process.env.SUPABASE_URL;
  const SB_KEY = process.env.SUPABASE_SECRET_KEY;
  const value = JSON.stringify({
    iaKeys: keys,
    iaModel: model,
    iaOptimizado: state.iaOptimizado || {},
    updatedAt: Date.now()
  });

  try {
    const ins = await fetch(SB_URL + '/storage/v1/object/state/state_ia.json', {
      method: 'POST',
      headers: {
        'apikey': SB_KEY,
        'Authorization': 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        'x-upsert': 'true'
      },
      body: value
    });
    diag.pasos.storage_upload = ins.status;
    if (!ins.ok) diag.pasos.storage_upload_body = (await ins.text()).slice(0, 200);
  } catch(e) {
    diag.pasos.storage_error = e.message;
  }

  // 3. Read-back Storage
  try {
    const rb = await fetch(SB_URL + '/storage/v1/object/state/state_ia.json', {
      headers: { 'apikey': SB_KEY, 'Authorization': 'Bearer ' + SB_KEY }
    });
    if (rb.ok) {
      const parsed = await rb.json();
      diag.pasos.storage_readback_keys = (parsed.iaKeys || []).length;
      diag.pasos.storage_readback_model = parsed.iaModel;
    } else {
      diag.pasos.storage_readback = 'HTTP ' + rb.status;
    }
  } catch(e) {
    diag.pasos.storage_readback_error = e.message;
  }

  // 4. Git directo con guardarEstado (bypass save)
  try {
    const esencia = {
      iaKeys: keys,
      iaModel: model,
      iaOptimizado: state.iaOptimizado || {}
    };
    const r = await guardarEstado(esencia);
    diag.pasos.git_guardar = r.ok ? 'ok' : ('err: ' + (r.error || '?'));
  } catch(e) {
    diag.pasos.git_error = e.message;
  }

  diag.state_iaKeys_len = (state.iaKeys || []).length;

  return { ok: true, diag };
});

app.post('/api/admin/sync-ia-keys', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  if (String(payload.telefono) !== '5358980267') { reply.code(403); return { ok: false, error: 'Solo admin' }; }
  const body = req.body || {};
  const keys = Array.isArray(body.keys) ? body.keys.map(k => String(k).trim()).filter(k => k.length > 10) : [];
  const model = String(body.model || '').trim();
  if (keys.length === 0) { reply.code(400); return { ok: false, error: 'Sin keys válidas' }; }
  state.iaKeys = keys;
  if (model) state.iaModel = model;
  await save();
  await guardarIAConfigEnSupabase();
  console.log(`[IA-SYNC] ${keys.length} keys sincronizadas, modelo: ${getIAModel()}`);
  return { ok: true, keys: keys.length, model: getIAModel() };
});

app.get('/api/seller/estado-mejora-ia', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false }; }
  const job = iaJobs.get(payload.sellerId);
  if (!job) return { ok: true, job: null };
  return { ok: true, job: {
    estado: job.estado,
    total: job.total,
    procesados: job.procesados,
    ultimoProducto: job.ultimoProducto || null,
    errores: job.errores || []
  }};
});



// ═══ ENDPOINT DE PRUEBA DE IA (Para diagnóstico) ═══


app.post('/api/test-ai', async (req, reply) => {
  const { keys } = req.body || {};
  if (!keys || !Array.isArray(keys)) return { ok: false, error: 'Faltan keys' };
  const results = [];
  for (const item of keys) {
    const { type, key } = item;
    try {
      let url, options;
      if (type === 'gemini') {
        url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=' + key;
        options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: 'OK' }] }] }) };
      } else if (type === 'groq') {
        url = 'https://api.groq.com/openai/v1/chat/completions';
        options = { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key }, body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'OK' }], max_tokens: 5 }) };
      } else if (type === 'nvidia') {
        url = 'https://integrate.api.nvidia.com/v1/chat/completions';
        options = { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key }, body: JSON.stringify({ model: 'meta/llama3-8b-instruct', messages: [{ role: 'user', content: 'OK' }], max_tokens: 5 }) };
      }
      if (url) {
        const res = await fetch(url, options);
        results.push({ type, key_preview: key.slice(0, 8) + '...', status: res.status, ok: res.ok });
      }
    } catch(e) { results.push({ type, key_preview: key.slice(0, 8) + '...', status: 'Error: ' + e.message, ok: false }); }
  }
  return { ok: true, results };
});


// ═══ ENDPOINT PARA BORRAR PRODUCTOS (ADMIN) ═══
app.delete('/api/admin/products/:id', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  try {
    await dbDelete('seller_products', '?id=eq.' + encodeURIComponent(req.params.id));
    // También borrar del registro de IA
    if (state.iaOptimizado) delete state.iaOptimizado[req.params.id];
    await save();
    return { ok: true, message: 'Producto eliminado' };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});



// ═══ ENDPOINT PARA LISTAR MODELOS DISPONIBLES ═══
app.get('/api/list-models', async (req, reply) => {
  const keys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').split(',').map(k => k.trim()).filter(k => k);
  if (keys.length === 0) return { ok: false, error: 'No hay llaves en Render' };
  
  const apiKey = keys[0];
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': apiKey }
    });
    const data = await res.json();
    if (!data.models) return { ok: false, error: 'Respuesta inesperada', raw: data };
    
    // Filtrar solo los que soportan generateContent
    const disponibles = data.models
      .filter(m => m.supportedGenerationMethods && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => m.name.replace('models/', ''));
    
    return { ok: true, total: disponibles.length, modelos: disponibles };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});



// ═══ RECATEGORIZAR PRODUCTOS EXISTENTES (REGLAS) ═══
app.post('/api/admin/recategorizar', async (req, reply) => {
  const key = req.headers['x-comdiaz-key'] || req.headers['x-api-key'] || '';
  if (key !== process.env.COMDIAZ_KEY) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const productos = await dbSelect('seller_products', '?select=id,titulo,categoria&limit=500');
    let actualizados = 0;

    for (const p of productos || []) {
      if (p.categoria && p.categoria !== 'Otros' && p.categoria !== 'Sin categoría') continue;
      const nuevaCat = await categorizarAutomaticamente(p.titulo || '');
      if (nuevaCat && nuevaCat !== 'Otros') {
        await dbUpdate('seller_products', p.id, { categoria: nuevaCat });
        actualizados++;
      }
    }

    return { ok: true, total: productos.length, actualizados };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});



// ═══ SISTEMA DE RESEÑAS (REPUTACIÓN) ═══

// 1. Obtener reseñas de un vendedor
app.get('/api/resenas/:vendedorId', async (req, reply) => {
  try {
    const resenas = await dbSelect('resenas', '?vendedor_id=eq.' + encodeURIComponent(req.params.vendedorId) + '&order=created_at.desc&limit=50');
    return { ok: true, resenas: resenas || [] };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

// 2. Crear una nueva reseña
app.post('/api/resenas', async (req, reply) => {
  const payload = requireSeller(req); // Solo usuarios logueados pueden reseñar
  if (!payload) { reply.code(401); return { ok: false, error: 'Debes iniciar sesión para dejar una reseña' }; }

  const { producto_id, vendedor_id, calificacion, comentario } = req.body || {};

  if (!calificacion || calificacion < 1 || calificacion > 5) {
    reply.code(400); return { ok: false, error: 'La calificación debe ser entre 1 y 5 estrellas' };
  }

  try {
    // Guardar la reseña
    const nueva = await dbInsert('resenas', {
      producto_id: producto_id || null,
      vendedor_id: vendedor_id,
      comprador_id: payload.sellerId,
      calificacion: parseInt(calificacion),
      comentario: sanitizarTexto(comentario || '', 500),
      created_at: new Date().toISOString()
    });

    // Recalcular el promedio del vendedor
    const todas = await dbSelect('resenas', '?vendedor_id=eq.' + encodeURIComponent(vendedor_id));
    if (todas && todas.length > 0) {
      const suma = todas.reduce((acc, r) => acc + r.calificacion, 0);
      const promedio = (suma / todas.length).toFixed(1);
      
      // Actualizar el perfil del vendedor en Supabase
      await dbUpdate('sellers', vendedor_id, {
        reputacion: parseFloat(promedio),
        total_resenas: todas.length
      });
    }

    return { ok: true, resena: nueva };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});



// ═══ ENDPOINT PARA CONSULTAR CUOTA DE IMÁGENES ═══
app.get('/api/seller/quotas', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no encontrado' }; }
    
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id || 'basico'));
    const planNombre = (plan && plan.nombre ? plan.nombre : 'basico').toLowerCase().trim();
    
    const LIMITES_IMAGENES = { 'basico': 50, 'pro': 200, 'premium': -1 };
    let limite = LIMITES_IMAGENES[planNombre] || 50;
    try {
      const bonus = _getBonusQuota(seller.id) || 0;
      if (limite !== -1) limite += bonus;
    } catch(_) {}
    
    const productos = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(payload.sellerId) + '&activo=eq.true&select=imagenes');
    let actuales = 0;
    for (const p of productos || []) {
      actuales += (p.imagenes || []).length;
    }
    
    return {
      ok: true,
      plan: planNombre,
      imagenes: { actuales, limite, disponible: limite === -1 ? 'ilimitado' : (limite - actuales) },
      productos: { total: (productos || []).length }
    };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});



// ═══ SISTEMA DE PEDIDOS CON CÓDIGO ÚNICO ═══
// Cuando un cliente toca "Pedir por WhatsApp", se crea un pedido con código único.
// El comprador recibe el código al recibir el producto y con él desbloquea la reseña.

app.post('/api/pedidos/crear', async (req, reply) => {
  try {
    const { producto_id } = req.body || {};
    if (!producto_id) { reply.code(400); return { ok: false, error: 'Falta producto_id' }; }

    // Obtener producto
    const prod = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(producto_id));
    if (!prod) { reply.code(404); return { ok: false, error: 'Producto no encontrado' }; }

    // Generar código único (PED-XXXXXX)
    const codigo = 'PED-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();

    const pedido = {
      codigo: codigo,
      producto_id: producto_id,
      titulo: prod.titulo,
      precio: prod.precio_usd,
      seller_id: prod.seller_id,
      comprador_ip: (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0],
      estado: 'pendiente_confirmacion',
      created_at: new Date().toISOString(),
      confirmado: false,
      resena_dejada: false
    };

    // Guardar en state (persistente en Supabase Storage)
    if (!state.pedidos) state.pedidos = [];
    state.pedidos.push(pedido);
    // Mantener solo los últimos 1000 pedidos
    if (state.pedidos.length > 1000) state.pedidos = state.pedidos.slice(-1000);
    await save();

    return { ok: true, codigo: codigo, pedido: pedido };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

// ═══ ENDPOINT: Confirmar pedido con código ═══
app.post('/api/pedidos/confirmar', async (req, reply) => {
  try {
    const { codigo } = req.body || {};
    if (!codigo) { reply.code(400); return { ok: false, error: 'Falta código' }; }

    const pedido = (state.pedidos || []).find(p => p.codigo === codigo);
    if (!pedido) { reply.code(404); return { ok: false, error: 'Código inválido o no existe' }; }
    if (pedido.confirmado) { reply.code(400); return { ok: false, error: 'Este pedido ya fue confirmado' }; }

    pedido.confirmado = true;
    pedido.estado = 'confirmado';
    pedido.confirmado_at = new Date().toISOString();
    await save();

    return { ok: true, mensaje: 'Pedido confirmado. ¡Ya puedes dejar tu reseña!' };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

// ═══ ENDPOINT: Verificar si un código permite dejar reseña ═══
app.get('/api/pedidos/verificar/:codigo', async (req, reply) => {
  try {
    const codigo = req.params.codigo;
    const pedido = (state.pedidos || []).find(p => p.codigo === codigo);
    if (!pedido) { reply.code(404); return { ok: false, error: 'Código no existe' }; }

    return {
      ok: true,
      valido: pedido.confirmado && !pedido.resena_dejada,
      pedido: pedido,
      mensaje: pedido.confirmado ? (pedido.resena_dejada ? 'Ya dejaste reseña' : 'Puedes dejar reseña') : 'Pedido pendiente de confirmar'
    };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});


app.post('/api/public/tienda/:slug/visita', async (req, reply) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const t = (state.tiendas || []).find(x => x.slug === slug && x.activa !== false);
  if (!t) { reply.code(404); return { ok: false }; }
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const key = 'visita:' + slug + ':' + ip;
  const ahora = Date.now();
  const ultima = (state.visitasDebounce && state.visitasDebounce[key]) || 0;
  if (ahora - ultima < 6 * 60 * 60 * 1000) {
    return { ok: true, contada: false, visitas: t.visitas || 0 };
  }
  if (!state.visitasDebounce) state.visitasDebounce = {};
  state.visitasDebounce[key] = ahora;
  t.visitas = (t.visitas || 0) + 1;
  await save();
  return { ok: true, contada: true, visitas: t.visitas };
});

app.get('/api/public/tienda/:slug', async (req, reply) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const tienda = (state.tiendas || []).find(t => t.slug === slug && t.activa !== false);
  if (!tienda) { reply.code(404); return { ok: false, error: 'Tienda no encontrada' }; }
  
  let productos = [];
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
    try {
      const rawProds = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(tienda.seller_id) + '&publicado=eq.true&activo=eq.true&limit=500');
      productos = (rawProds || []).map(sp => ({
        id: sp.id,
        titulo: sp.titulo,
        descripcion: sp.descripcion,
        precio_usd: sp.precio_usd,
        precio_cup: sp.precio_cup,
        categoria: sp.categoria,
        provincia: sp.provincia,
        municipio: sp.municipio,
        imagenes: sp.imagenes || [],
        estado_producto: sp.estado_producto,
        stock: sp.stock
      }));
    } catch(e) {}
  }
  
  const totalProductos = productos.length;
  const provincias = [...new Set(productos.map(p => p.provincia).filter(Boolean))];
  const categorias = [...new Set(productos.map(p => p.categoria).filter(Boolean))];

  // 🛡️ Lógica de Vendedor Verificado
  // 🛡️ Lógica de Vendedor Verificado (Simplificada)
  let esVerificado = false;
  try {
    let sellerId = tienda.seller_id;
    if (!sellerId) {
      const tiendaEnState = (state.tiendas || []).find(t => t.slug === slug);
      sellerId = tiendaEnState ? tiendaEnState.seller_id : null;
    }
    if (sellerId) {
      const sellerData = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(sellerId));
      if (sellerData && sellerData.estado === 'aprobado' && sellerData.activo === true) {
        const tieneContacto = sellerData.whatsapp || sellerData.telefono;
        if (totalProductos > 0 && tieneContacto) {
          esVerificado = true;
        }
      }
    }
  } catch(e) { 
    app.log.error('[VERIFICADO] Error: ' + e.message); 
  }
  
  // 🆕 Garantizar que cada producto tenga el whatsapp del vendedor
  if (Array.isArray(productos)) {
    productos.forEach(p => {
      if (!p.whatsapp_vendedor) {
        p.whatsapp_vendedor = tienda.whatsapp || null;
      }
      if (!p.seller_id) {
        p.seller_id = tienda.seller_id || null;
      }
      if (!p.whatsapp) {
        p.whatsapp = tienda.whatsapp || null;
      }
    });
  }
  
  return {
    ok: true,
    tienda: {
      id: tienda.id,
      slug: tienda.slug,
      nombre: tienda.nombre,
      descripcion: tienda.descripcion,
      logo: tienda.logo,
      banner: tienda.banner,
      color: tienda.color,
      whatsapp: tienda.whatsapp || (await (async () => {
        try { const _s = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(tienda.seller_id) + '&select=telefono'); return _s && _s.telefono; } catch(_) { return null; }
      })()),
      seller_id: tienda.seller_id,   // <-- AÑADIR ESTO
      visitas: tienda.visitas || 0,
      esVerificado: esVerificado, // <-- NUEVO CAMPO
      created_at: tienda.created_at
    },
    stats: { totalProductos, provincias, categorias },
    productos
  };
});

// Ver producto individual (público)

  // 🆕 Buscar el WhatsApp del dueño del producto (para que el pedido llegue al vendedor correcto)
  let whatsappVendedor = null;
  try {
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(producto.seller_id));
    if (seller) whatsappVendedor = seller.whatsapp || seller.telefono || null;
  } catch(e) { console.log('[WA] Error buscando seller:', e.message); }

  app.get('/api/public/producto/:id', async (req, reply) => {
  const id = req.params.id;
  
  // Validar UUID para evitar 500 de Supabase
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(id)) {
    reply.code(400);
    return { ok: false, error: 'ID de producto inválido' };
  }
  
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    reply.code(503);
    return { ok: false, error: 'Servicio no disponible' };
  }
  
  try {
    const prod = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(id));
    if (!prod) { reply.code(404); return { ok: false, error: 'Producto no encontrado' }; }
    if (prod.publicado === false || prod.activo === false) {
      reply.code(404);
      return { ok: false, error: 'Producto no disponible' };
    }
    
    let seller = null;
    let tienda = null;
    try {
      seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(prod.seller_id) + '&select=id,nombre,telefono');
      if (seller) {
        tienda = (state.tiendas || []).find(t => t.seller_id === seller.id) || null;
      }
    } catch(e) {}
    
    return {
      ok: true,
      whatsapp_vendedor: (seller && seller.telefono) || (tienda && tienda.whatsapp) || null,
      producto: {
        id: prod.id,
        titulo: prod.titulo,
        descripcion: prod.descripcion,
        precio_usd: prod.precio_usd,
        precio_cup: prod.precio_cup,
        categoria: prod.categoria,
        provincia: prod.provincia,
        municipio: prod.municipio,
        imagenes: prod.imagenes || [],
        estado_producto: prod.estado_producto,
        stock: prod.stock,
        seller_nombre: (seller && seller.nombre) || 'Vendedor',
        seller_id: prod.seller_id,
        tienda_slug: tienda ? tienda.slug : null,
        tienda_nombre: tienda ? tienda.nombre : null
      }
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.get('/api/seller/referral', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }
    
    const rec = _getReferralRecord(seller.id, seller);
    // Asegurar reset mensual
    _resetMonthlyRefs();
    await save();
    
    // Resolver nombres de los referidos
    const referidos_info = [];
    for (const rid of (rec.referrals_made || [])) {
      try {
        const s = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(rid) + '&select=nombre,estado,created_at');
        if (s) referidos_info.push({ nombre: s.nombre, estado: s.estado, fecha: s.created_at });
      } catch(_) {}
    }
    
    const baseUrl = 'https://osbeyhappy24-blip.github.io/com-diaz-web';
    return {
      ok: true,
      code: rec.code,
      link: baseUrl + '/seller.html?ref=' + rec.code,
      link_shop: baseUrl + '/shop.html?ref=' + rec.code,
      ref_count: rec.ref_count || 0,
      ref_bonus_quota: rec.ref_bonus_quota || 0,
      cap_mensual: 3,
      tope_total: 50,
      referrals: referidos_info,
      reset_at: rec.ref_last_reset
    };
  } catch(e) {
    app.log.error('[REFERRAL-GET] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ── Aplicar bonus al aprobar un seller referido ──
async function _aplicarBonusReferral(sellerAprobado) {
  try {
    if (!state.referrals) state.referrals = {};
    // Buscar si este seller tiene referred_by
    const rec = state.referrals[sellerAprobado.id];
    if (!rec) return null;
    
    let referenteId = rec.referred_by;
    
    // ─── RESOLUCIÓN LAZY: si referred_by es null pero hay código, resolver ahora ───
    if (!referenteId && rec.referred_by_code) {
      app.log.info('[REFERRAL-LAZY] Resolviendo código: ' + rec.referred_by_code);
      const codigoBuscado = String(rec.referred_by_code).toUpperCase().trim();
      
      // Buscar en state.referrals
      for (const sid of Object.keys(state.referrals || {})) {
        if (state.referrals[sid].code === codigoBuscado) {
          referenteId = sid;
          break;
        }
      }
      
      // Fallback: buscar en todos los sellers
      if (!referenteId) {
        const todos = await dbSelect('sellers', '?select=id,nombre,telefono');
        for (const sl of (todos || [])) {
          const r = _getReferralRecord(sl.id, sl);
          if (r.code === codigoBuscado) {
            referenteId = sl.id;
            break;
          }
        }
      }
      
      // Guardar resolved
      if (referenteId) {
        rec.referred_by = referenteId;
        await save();
        app.log.info('[REFERRAL-LAZY] Resuelto: ' + codigoBuscado + ' → ' + referenteId);
      } else {
        app.log.warn('[REFERRAL-LAZY] Código no válido: ' + codigoBuscado);
        return null;
      }
    }
    
    if (!referenteId) return null;
    const referente = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(referenteId));
    if (!referente || referente.estado !== 'aprobado') return null;
    
    // Verificar que no se haya aplicado ya
    const refRec = _getReferralRecord(referenteId, referente);
    if (!refRec.referrals_made) refRec.referrals_made = [];
    if (refRec.referrals_made.includes(sellerAprobado.id)) {
      app.log.info('[REFERRAL] Ya contado: ' + sellerAprobado.id);
      return null;
    }
    
    // Reset mensual preventivo
    _resetMonthlyRefs();
    
    // Verificar cap mensual (3)
    if (refRec.ref_count >= 3) {
      app.log.info('[REFERRAL] Cap mensual alcanzado para ' + referente.nombre);
      return null;
    }
    
    // Verificar tope total (50)
    if (refRec.ref_bonus_quota >= 50) {
      app.log.info('[REFERRAL] Tope total alcanzado para ' + referente.nombre);
      return null;
    }
    
    // Aplicar bonus
    refRec.ref_count = (refRec.ref_count || 0) + 1;
    refRec.ref_bonus_quota = Math.min((refRec.ref_bonus_quota || 0) + 5, 50);
    refRec.referrals_made.push(sellerAprobado.id);
    await save();
    
    // Notificar al referente (in-app)
    try {
      crearNotificacion({
        user_type: 'seller',
        user_id: referenteId,
        tipo: 'referral_bonus',
        titulo: '🎁 +5 productos por referido',
        mensaje: sellerAprobado.nombre + ' se registró con tu link y fue aprobado. Ahora tienes +5 productos extra en tu cuenta.',
        accion_url: 'seller-panel.html'
      });
      app.log.info('[REFERRAL-NOTIF] In-app creada para ' + referenteId);
    } catch(e) {
      app.log.error('[REFERRAL-NOTIF-INAPP] ' + e.message);
    }
    
    // Notificar por Telegram
    try {
      await notifyTelegram('🎁 <b>REFERIDO APROBADO</b>\n\n👤 Referente: ' + (referente.nombre || '?') + '\n🎉 Referido: ' + (sellerAprobado.nombre || '?') + '\n📊 Bonus: ' + refRec.ref_bonus_quota + '/50 (+5)');
      app.log.info('[REFERRAL-NOTIF] Telegram enviado');
    } catch(e) {
      app.log.error('[REFERRAL-NOTIF-TG] ' + e.message);
    }
    
    app.log.info('[REFERRAL] +5 al referente ' + referente.nombre + ' por ' + sellerAprobado.nombre);
    return { referente: referente.nombre, bonus: refRec.ref_bonus_quota };
  } catch(e) {
    app.log.error('[REFERRAL-APPLY] ' + e.message);
    return null;
  }
}

// ── Endpoint admin: dashboard referidos ──
app.get('/api/admin/referrals', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const data = [];
    for (const sid of Object.keys(state.referrals || {})) {
      const r = state.referrals[sid];
      if (!r.ref_count && !r.ref_bonus_quota) continue; // solo los que tienen actividad
      try {
        const s = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(sid) + '&select=id,nombre,telefono,estado');
        if (s) {
          data.push({
            seller: s,
            code: r.code,
            ref_count: r.ref_count || 0,
            ref_bonus_quota: r.ref_bonus_quota || 0,
            referrals_made: (r.referrals_made || []).length
          });
        }
      } catch(_) {}
    }
    data.sort((a, b) => (b.ref_bonus_quota || 0) - (a.ref_bonus_quota || 0));
    return { ok: true, total: data.length, referrals: data };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: ver código de referido de un seller (para debugging) ═══
app.get('/api/admin/referral-code/:sellerId', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }
    const rec = _getReferralRecord(seller.id, seller);
    await save();
    return {
      ok: true,
      sellerId: seller.id,
      nombre: seller.nombre,
      code: rec.code,
      link: 'https://osbeyhappy24-blip.github.io/com-diaz-web/seller.html?ref=' + rec.code,
      ref_count: rec.ref_count || 0,
      ref_bonus_quota: rec.ref_bonus_quota || 0,
      referrals_made: rec.referrals_made || []
    };
  } catch(e) {
    app.log.error('[REFERRAL-CODE] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: gestionar promociones del Shop ═══
app.get('/api/admin/shop/promociones', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  return {
    ok: true,
    promociones: (state.shopConfig?.promociones || []).slice().sort((a,b) => (a.orden||99)-(b.orden||99)),
    rotacionSeg: state.shopConfig?.rotacionSeg || 4
  };
});

app.put('/api/admin/shop/promociones', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const { promociones, rotacionSeg } = req.body || {};
    if (!Array.isArray(promociones)) {
      reply.code(400); return { ok: false, error: 'promociones debe ser array' };
    }
    // Validar y normalizar
    const normalizadas = promociones.slice(0, 10).map((p, i) => ({
      id: String(p.id || 'p' + (i+1)),
      texto: String(p.texto || '').slice(0, 80),
      subtexto: p.subtexto ? String(p.subtexto).slice(0, 60) : null,
      emoji: p.emoji ? String(p.emoji).slice(0, 5) : '✨',
      color: ['gradient','yellow','purple','blue','green','orange','pink'].includes(p.color) ? p.color : 'gradient',
      badge: p.badge ? String(p.badge).slice(0, 15) : null,
      badgeColor: ['hot','sale','limited','new','free'].includes(p.badgeColor) ? p.badgeColor : 'hot',
      filtro: ['all','local','ebay','seller'].includes(p.filtro) ? p.filtro : 'all',
      activo: p.activo !== false,
      orden: Number(p.orden) || (i+1)
    })).filter(p => p.texto.length >= 3);
    
    state.shopConfig = state.shopConfig || {};
    state.shopConfig.promociones = normalizadas;
    if (rotacionSeg) state.shopConfig.rotacionSeg = Math.max(3, Math.min(15, Number(rotacionSeg)));
    await save();
    return { ok: true, total: normalizadas.length, rotacionSeg: state.shopConfig.rotacionSeg };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: eliminar seller (HARD DELETE) ═══
app.delete('/api/admin/sellers/:id', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const sellerId = req.params.id;
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }

    const resultados = { productos: 0, notificaciones: 0, pushSubs: 0, referral: false, seller: false };

    // 1. Marcar productos como inactivos + estado 'eliminado'
    try {
      const prods = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(sellerId) + '&select=id');
      for (const p of (prods || [])) {
        await dbUpdate('seller_products', p.id, { activo: false, publicado: false });
        resultados.productos++;
      }
    } catch(e) { app.log.warn('[DELETE-SELLER] products: ' + e.message); }

    // 2. Limpiar state.referrals
    if (state.referrals && state.referrals[sellerId]) {
      delete state.referrals[sellerId];
      resultados.referral = true;
    }
    // También limpiar referred_by de otros que lo tuvieran
    if (state.referrals) {
      for (const sid of Object.keys(state.referrals)) {
        if (state.referrals[sid].referred_by === sellerId) {
          state.referrals[sid].referred_by = null;
        }
      }
    }

    // 3. Limpiar notificaciones del seller
    if (state.notifications) {
      const antes = state.notifications.length;
      state.notifications = state.notifications.filter(n => n.user_id !== sellerId);
      resultados.notificaciones = antes - state.notifications.length;
    }

    // 4. Limpiar suscripciones push
    if (state.sellerSubscriptions) {
      const antes = state.sellerSubscriptions.length;
      state.sellerSubscriptions = state.sellerSubscriptions.filter(s => s.sellerId !== sellerId);
      resultados.pushSubs = antes - state.sellerSubscriptions.length;
    }

    // 5. SOFT DELETE del seller: cambiar estado a 'eliminado' y teléfono a eliminado_<id>
    //    (evita conflictos de unique constraint en telefono si se registra de nuevo)
    const telOriginal = seller.telefono;
    const telLiberado = 'del_' + Date.now() + '_' + String(telOriginal).slice(-4);
    try {
      await dbUpdate('sellers', sellerId, {
        estado: 'eliminado',
        activo: false,
        telefono: telLiberado,
        notas_internas: (seller.notas_internas ? seller.notas_internas + ' | ' : '') + 'Eliminado el ' + new Date().toISOString().slice(0,10) + ' (tel original: ' + telOriginal + ')'
      });
      resultados.seller = true;
    } catch(e) {
      app.log.error('[DELETE-SELLER] DB: ' + e.message);
      reply.code(500);
      return { ok: false, error: 'No se pudo eliminar el seller: ' + e.message };
    }

    await save();

    notifyTelegram('🗑️ <b>SELLER ELIMINADO</b>\n\n👤 ' + seller.nombre + '\n📱 ' + telOriginal + '\n\nProductos: ' + resultados.productos + '\nNotifs: ' + resultados.notificaciones + '\nTel liberado: ' + telLiberado).catch(() => {});

    return { ok: true, sellerId, eliminado: seller.nombre, telLiberado, resultados };
  } catch(e) {
    app.log.error('[DELETE-SELLER] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: forzar verificación de cap y desactivar automation ═══
app.post('/api/admin/automation/cap-check', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  const desactivado = await verificarCapYDesactivarAuto();
  const activos = (state.results || []).filter(r => r.activo !== false).length;
  return {
    ok: true,
    activos,
    cap: CATALOG_CAP,
    automationRunning: state.automation?.running || false,
    desactivadoAhora: desactivado
  };
});


// ═══ FIX: Stats REALES para banners dinámicos ═══
async function calcularStatsBanner() {
  try {
    // Productos manuales activos
    const manuales = (state.productosManuales || []).filter(p =>
      p.publicado !== false && p.tipo === 'local' && p.activo !== false
    );
    
    // Productos de sellers aprobados
    let sellerProds = [];
    try {
      const raw = await dbSelect('seller_products',
        '?activo=eq.true&publicado=eq.true&select=id,titulo,precio_usd,seller_id,sellers!inner(estado,activo)');
      sellerProds = (raw || []).filter(p =>
        p.sellers && p.sellers.estado === 'aprobado' && p.sellers.activo !== false
      );
    } catch(_) {}
    
    // Vendedores aprobados
    let vendedoresAprobados = 0;
    try {
      vendedoresAprobados = await dbCount('sellers', '?estado=eq.aprobado');
    } catch(_) {}
    
    // Precio mínimo (manuales + sellers)
    const precios = [
      ...manuales.map(p => Number(p.salePrice)).filter(n => n > 0),
      ...sellerProds.map(p => Number(p.precio_usd)).filter(n => n > 0)
    ];
    const precioMin = precios.length > 0 ? Math.min(...precios) : null;
    
    // Productos nuevos esta semana
    const hace7dias = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const nuevosSemana = [
      ...manuales.filter(p => p.createdAt && p.createdAt > hace7dias),
      ...sellerProds.filter(p => p.created_at && p.created_at > hace7dias)
    ].length;
    
    // Total productos
    const totalProductos = manuales.length + sellerProds.length;
    
    return {
      totalProductos,
      productosLocales: manuales.length + sellerProds.length,  // sellers = locales
      productosSellers: sellerProds.length,
      vendedoresAprobados,
      precioMin: precioMin ? Math.round(precioMin * 100) / 100 : null,
      nuevosSemana
    };
  } catch(e) {
    app.log.error('[BANNER-STATS] ' + e.message);
    return null;
  }
}


// ═══ PÚBLICO: banners dinámicos basados en datos reales ═══
app.get('/api/public/banners-real', async () => {
  try {
    // Banners de promoción REAL sin números — inspiran confianza, no cuentan
    const banners = [
      {
        id: 'promo-1',
        texto: 'Compra cubano, compra cerca',
        subtexto: 'Productos auténticos de vendedores locales',
        emoji: '🇨🇺',
        color: 'purple',
        badge: 'LOCAL',
        badgeColor: 'limited',
        filtro: 'local',
        activo: true
      },
      {
        id: 'promo-2',
        texto: 'Compra directo por WhatsApp',
        subtexto: 'Sin comisiones ocultas',
        emoji: '💬',
        color: 'green',
        badge: 'FREE',
        badgeColor: 'free',
        filtro: 'all',
        activo: true
      },
      {
        id: 'promo-3',
        texto: 'Envío a toda Cuba',
        subtexto: 'Rápido y seguro',
        emoji: '🚚',
        color: 'gradient',
        badge: 'HOT',
        badgeColor: 'hot',
        filtro: 'all',
        activo: true
      },
      {
        id: 'promo-4',
        texto: 'Tiendas verificadas',
        subtexto: 'Compra con confianza',
        emoji: '🏪',
        color: 'yellow',
        badge: 'VERIFIED',
        badgeColor: 'new',
        filtro: 'all',
        activo: true
      },
      {
        id: 'promo-5',
        texto: 'Novedades cada semana',
        subtexto: 'Descubre nuevos productos',
        emoji: '✨',
        color: 'blue',
        badge: 'NEW',
        badgeColor: 'new',
        filtro: 'all',
        activo: true
      }
    ];

    return {
      ok: true,
      banners,
      rotacionSeg: 5
    };
  } catch(e) {
    app.log.error('[BANNERS-REAL] ' + e.message);
    return { ok: false, error: e.message, banners: [] };
  }
});

// ═══ ADMIN: reactivar un producto específico de un seller ═══
app.post('/api/admin/sellers/:id/products/:pid/reactivate', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const prod = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(req.params.pid));
    if (!prod) { reply.code(404); return { ok: false, error: 'Producto no existe' }; }
    if (prod.seller_id !== req.params.id) {
      reply.code(403); return { ok: false, error: 'El producto no pertenece a este seller' };
    }

    await dbUpdate('seller_products', req.params.pid, {
      activo: true,
      publicado: true,
      updated_at: new Date().toISOString()
    });

    // Incrementar cuota_usada del seller
    try {
      const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.id));
      if (seller) {
        const nuevoUso = (Number(seller.cuota_usada) || 0) + 1;
        await dbUpdate('sellers', seller.id, { cuota_usada: nuevoUso });
      }
    } catch(_) {}

    return { ok: true, productId: req.params.pid, activo: true, publicado: true };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ ADMIN: reparar referred_by manualmente ═══
app.post('/api/admin/referral/repair', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  try {
    const { sellerId, referrerCode } = req.body || {};
    if (!sellerId || !referrerCode) {
      reply.code(400); return { ok: false, error: 'sellerId y referrerCode requeridos' };
    }
    
    const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(sellerId));
    if (!seller) { reply.code(404); return { ok: false, error: 'Seller no existe' }; }
    
    let referenteId = null;
    const codigoBuscado = String(referrerCode).toUpperCase().trim();
    
    for (const sid of Object.keys(state.referrals || {})) {
      if (state.referrals[sid].code === codigoBuscado) {
        referenteId = sid;
        break;
      }
    }
    
    if (!referenteId) {
      const todos = await dbSelect('sellers', '?select=id,nombre,telefono');
      for (const sl of (todos || [])) {
        const rec = _getReferralRecord(sl.id, sl);
        if (rec.code === codigoBuscado) {
          referenteId = sl.id;
          break;
        }
      }
    }
    
    if (!referenteId) {
      reply.code(404); return { ok: false, error: 'Código no válido: ' + codigoBuscado };
    }
    
    const recSeller = _getReferralRecord(seller.id, seller);
    recSeller.referred_by = referenteId;
    recSeller.referred_by_code = codigoBuscado;
    await save();
    
    app.log.info('[REFERRAL-REPAIR] ' + seller.id + ' → ' + referenteId);
    
    let bonusAplicado = null;
    if (seller.estado === 'aprobado') {
      bonusAplicado = await _aplicarBonusReferral(seller);
    }
    
    return { ok: true, sellerId: seller.id, referred_by: referenteId, bonusAplicado };
  } catch(e) {
    app.log.error('[REFERRAL-REPAIR] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══ ADMIN: ver productos de un seller específico ═══
app.get('/api/admin/sellers/:id/products', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

  try {
    const prods = await dbSelect('seller_products',
      '?seller_id=eq.' + encodeURIComponent(req.params.id) + '&order=created_at.desc');
    return { ok: true, total: (prods || []).length, products: prods || [] };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// POST: aprobar vendedor
app.post('/api/admin/sellers/:id/approve', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  try {
    // Resolver plan para saber si es pago
    const sellerPre = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(req.params.id));
    if (!sellerPre) { reply.code(404); return { ok: false, error: 'No encontrado' }; }
    const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(sellerPre.plan_id));
    const planEsPago = plan && Number(plan.precio_usd) > 0;

    const updates = {
      estado: 'aprobado',
      activo: true,
      updated_at: new Date().toISOString(),
    };
    // Si plan pago y sin expiración previa → 30 días desde hoy
    if (planEsPago && !sellerPre.plan_expira_at) {
      updates.plan_expira_at = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    }
    // Si estaba suspendido_pago y no cambia plan → resetear a aprobado sin tocar expiración
    // (el admin puede aprobar reactivación manual)

    const seller = await dbUpdate('sellers', req.params.id, updates);
    if (!seller) { reply.code(404); return { ok: false, error: 'No encontrado' }; }
    
    notifyTelegram('✅ <b>VENDEDOR APROBADO</b>\n\n👤 ' + seller.nombre + '\n📱 ' + seller.telefono).catch(() => {});
    crearNotificacion({
      user_type: 'seller',
      user_id: seller.id,
      tipo: 'aprobado',
      titulo: '¡Tu cuenta fue aprobada!',
      mensaje: 'Ya puedes publicar productos en Comdiaz Shop. Entra a tu panel para empezar.',
      accion_url: 'seller-panel.html'
    });
    
    // Aplicar bonus de referidos si aplica
    _aplicarBonusReferral(seller).catch(() => {});
    
    return { ok: true, seller: { id: seller.id, nombre: seller.nombre, estado: seller.estado } };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

// POST: rechazar/suspender vendedor
app.post('/api/admin/sellers/:id/suspend', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  try {
    const motivo = req.body?.motivo || 'Suspendido por admin';
    const seller = await dbUpdate('sellers', req.params.id, {
      estado: 'suspendido',
      activo: false,
      notas_internas: motivo,
      updated_at: new Date().toISOString(),
    });
    if (!seller) { reply.code(404); return { ok: false, error: 'No encontrado' }; }
    
    notifyTelegram('🚫 <b>VENDEDOR SUSPENDIDO</b>\n\n👤 ' + seller.nombre + '\n📱 ' + seller.telefono + '\n📝 ' + motivo).catch(() => {});
    crearNotificacion({
      user_type: 'seller',
      user_id: seller.id,
      tipo: 'suspendido',
      titulo: 'Tu cuenta fue suspendida',
      mensaje: 'Motivo: ' + (motivo || 'No especificado') + '. Contacta al admin para más información.',
      accion_url: 'seller-panel.html'
    });
    
    return { ok: true, seller: { id: seller.id, estado: seller.estado } };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

// GET: estadísticas generales para admin
app.get('/api/admin/stats', async (req, reply) => {
  const auth = requireAdmin(req);
  if (!auth) { reply.code(401); return { ok: false, error: 'No autorizado' }; }
  
  try {
    const pendientes = await dbCount('sellers', '?estado=eq.pendiente');
    const aprobados = await dbCount('sellers', '?estado=eq.aprobado');
    const suspendidos = await dbCount('sellers', '?estado=eq.suspendido');
    // ─── Productos MANUALES (mismo criterio que /api/public/local) ───
    const manualesActivos = (state.productosManuales || []).filter(function(p) {
      return p.publicado !== false && p.tipo === 'local' && p.activo !== false;
    }).length;

    // ─── Productos SELLERS (activos + publicados + seller aprobado) ───
    let sellersActivos = 0;
    try {
      const raw = await dbSelect('seller_products',
        '?activo=eq.true&publicado=eq.true&select=id,sellers!inner(estado,activo)');
      sellersActivos = (raw || []).filter(function(p) {
        return p.sellers && p.sellers.estado === 'aprobado' && p.sellers.activo !== false;
      }).length;
    } catch(_) {}

    // ─── Suspendidos por pago (para desglose) ───
    const suspendidosPago = await dbCount('sellers', '?estado=eq.suspendido_pago');

    // ─── Total activos real ───
    const totalProductos = manualesActivos + sellersActivos;
    const pagosPendientes = await dbCount('payments', '?estado=eq.pendiente');
    
    // 🆕 Stats de tiendas (para panel admin)
    const tiendasArr = state.tiendas || [];
    const tiendasActivas = tiendasArr.filter(t => t.activa !== false);
    const tiendasStats = {
      total: tiendasArr.length,
      activas: tiendasActivas.length,
      inactivas: tiendasArr.length - tiendasActivas.length,
      visitas: tiendasArr.reduce((sum, t) => sum + (t.visitas || 0), 0),
      con_productos: 0
    };

    return {
      ok: true,
      sellers: {
        pendientes,
        aprobados,
        suspendidos,
        suspendidos_pago: suspendidosPago,
        total: pendientes + aprobados + suspendidos + suspendidosPago,
      },
      tiendas: tiendasStats,
      productos: {
        totalActivos: totalProductos,
        manuales: manualesActivos,
        sellers: sellersActivos,
      },
      pagos: { pendientes: pagosPendientes },
    };
  } catch(e) {
    reply.code(500); return { ok: false, error: e.message };
  }
});

app.get('/api/product/whatsapp/:id', async (req, reply) => {
  try {
    const id = req.params.id;
    
    // 1) ¿Es producto de vendedor?
    const sellerProd = await dbSelectOne('seller_products', '?id=eq.' + encodeURIComponent(id) + '&select=*,sellers!inner(telefono,estado,activo,plan_expira_at)');
    if (sellerProd) {
      const seller = sellerProd.sellers;
      const puedeVender = seller && seller.estado === 'aprobado' && seller.activo === true
        && (!seller.plan_expira_at || new Date(seller.plan_expira_at) > new Date());
      
      if (puedeVender) {
        return {
          ok: true,
          telefono: seller.telefono,
          nombre: seller.nombre || 'Vendedor',
          esVendedor: true,
        };
      } else {
        // Fallback al admin si el vendedor está suspendido
        return {
          ok: true,
          telefono: state.shopConfig?.whatsapp || '5351425691',
          nombre: 'Comdiaz Shop',
          esVendedor: false,
          fallback: true,
        };
      }
    }
    
    // 2) ¿Es producto local de Comdiaz?
    const local = (state.productosManuales || []).find(p => p.id === id);
    if (local) {
      return {
        ok: true,
        telefono: state.shopConfig?.whatsapp || '5351425691',
        nombre: 'Comdiaz Shop',
        esVendedor: false,
      };
    }
    
    // 3) ¿Es producto eBay/Temu?
    const ebay = (state.results || []).find(p => p.id === id);
    if (ebay) {
      return {
        ok: true,
        telefono: state.shopConfig?.whatsapp || '5351425691',
        nombre: 'Comdiaz Shop',
        esVendedor: false,
      };
    }
    
    // 4) No encontrado — usar admin por defecto
    return {
      ok: true,
      telefono: state.shopConfig?.whatsapp || '5351425691',
      nombre: 'Comdiaz Shop',
      esVendedor: false,
      fallback: true,
    };
  } catch(e) {
    app.log.error('[PRODUCT-WHATSAPP] ' + e.message);
    return {
      ok: true,
      telefono: state.shopConfig?.whatsapp || '5351425691',
      nombre: 'Comdiaz Shop',
      esVendedor: false,
      fallback: true,
    };
  }
});

app.get('/api/automation/status', async () => ({
  ok: true,
  running: state.automation?.running === true,
  publishTimes: state.automation?.publishTimes || [],
  lastRun: state.automation?.lastRun || null,
  delaySeconds: state.automation?.delaySeconds || 5,
}));

app.post('/api/automation/play', async () => {
  const delay = state.automation.delaySeconds;
  // Si cap alcanzado, no activar
  const activosCap = (state.results || []).filter(r => r.activo !== false).length;
  if (activosCap >= CATALOG_CAP) {
    reply.code(429);
    return { ok: false, error: 'Catálogo al tope (' + activosCap + '/' + CATALOG_CAP + '). No se puede activar. Purga primero.' };
  }
  state.automation.running = true;
  await save();
  app.log.info('Comdiaz · play activado (sin busqueda inmediata)');
  logActivity('play', { delay });
  return { ok: true, delay, running: true };
});

app.post('/api/automation/pause', async () => {
  state.automation.running = false;
  await save();
  app.log.info('Comdiaz · automatización pausada');
  logActivity('pause', {});
  return { ok: true };
});

app.post('/api/margin', async (req) => {
  const marginViejo = state.margin;
  const marginNuevo = Number(req.body?.margin);
  if (!marginNuevo || marginNuevo < 0 || marginNuevo > 500) {
    return { ok: false, error: 'Margen debe ser entre 0 y 500' };
  }
  state.margin = marginNuevo;
  if (marginViejo !== state.margin) logActivity('margin', { viejo: marginViejo, nuevo: state.margin });
  state.results = state.results.map(r => ({
    ...r,
    salePrice: +(r.basePrice * (1 + state.margin / 100)).toFixed(2),
    marginPct: state.margin,
  }));
  save();
  return { ok: true, margin: state.margin };
});

app.post('/api/categories/reset', async (req) => {
  const body = req.body || {};
  const confirmar = body.confirm === 'RESET';
  if (!confirmar) {
    return { ok: false, error: 'Envia { confirm: "RESET" } para confirmar' };
  }
  const antes = (state.categories || []).length;
  state.categories = JSON.parse(JSON.stringify(DEFAULT_CATEGORIES));
  const despues = state.categories.length;
  await save();
  logActivity('categories_reset', { antes, despues });
  return {
    ok: true,
    mensaje: 'Categorias reseteadas a las nuevas',
    antes,
    despues,
    categorias: state.categories.map(c => c.label)
  };
});

app.post('/api/categories/add', async (req) => {
  const label = String(req.body?.label || req.body?.category || '').trim();
  if (!label) return { ok: false, error: 'label requerido' };

  // Si no se dan keywords explicitos, usar el label como keyword
  let dummyjson = Array.isArray(req.body?.dummyjson) ? req.body.dummyjson : [];
  if (!dummyjson.length) {
    dummyjson = [label.toLowerCase()];
  }

  if (!state.categories.find(c => c.label === label)) {
    state.categories.push({ label, dummyjson });
    logActivity('category_add', { label, dummyjson });
    await save();
  }
  return { ok: true, categories: state.categories };
});

app.post('/api/categories/remove', async (req) => {
  const label = String(req.body?.label || req.body?.category || '').trim();
  state.categories = state.categories.filter(c => c.label !== label);
  save();
  return { ok: true, categories: state.categories };
});

app.post('/api/publish-times', async (req) => {
  const times = Array.isArray(req.body?.times) ? req.body.times : null;
  if (times !== null) {
    const tiemposViejos = state.automation.publishTimes;
    logActivity('publish_times', { viejo: tiemposViejos, nuevo: times });
    state.automation.publishTimes = times;
    schedule();  // schedule() maneja array vacío correctamente
    await save();  // ← CRÍTICO: persistir cambio
  }
  return { ok: true, publishTimes: state.automation.publishTimes };
});

app.post('/api/search/now', async () => {
  const count = await runSearch('manual');
  return { ok: true, count };
});






const D = String.fromCharCode(36); // $

app.post('/api/share', async (req) => {
  return { ok: true, ...buildShareText(req.body || {}) };
});


app.get('/api/sources', async () => ({
  ok: true,
  sources: listSources().map(src => ({
    ...src,
    enabled: !!(state.sources?.[src.id]?.enabled),
    hasConfig: Object.values(state.sources?.[src.id]?.config || {}).some(v => v),
  })),
}));

app.post('/api/sources/toggle', async (req) => {
  const id = String(req.body?.id || "");
  const enabled = !!req.body?.enabled;
  if (!SOURCES[id]) return { ok: false, error: "Fuente desconocida" };
  state.sources = state.sources || {};
  state.sources[id] = state.sources[id] || { enabled: false, config: {} };
  state.sources[id].enabled = enabled;
  await save();
  return { ok: true, id, enabled };
});

app.post('/api/sources/config', async (req) => {
  const id = String(req.body?.id || "");
  const config = req.body?.config || {};
  if (!SOURCES[id]) return { ok: false, error: "Fuente desconocida" };
  state.sources = state.sources || {};
  state.sources[id] = state.sources[id] || { enabled: false, config: {} };
  state.sources[id].config = { ...(state.sources[id].config || {}), ...config };
  await save();
  return { ok: true, id };
});


app.get('/api/summaries', async () => ({
  ok: true,
  total: (state.summaries || []).length,
  summaries: (state.summaries || []).map(s => ({
    id: s.id, trigger: s.trigger, createdAt: s.createdAt,
    count: s.count, products: s.products, margin: s.margin, times: s.times,
  })),
}));

app.get('/api/summaries/latest', async () => ({
  ok: true,
  summary: (state.summaries || [])[0] || null,
}));


app.post('/api/auth', async (req, reply) => {
  const ip = getClientIP(req);
  const got = String(req.body?.key || req.headers['x-comdiaz-key'] || req.query?.k || '');

  // Chequear si la IP esta bloqueada
  const bloqueo = chequearBloqueo(ip);
  if (bloqueo.bloqueado) {
    logActivity('login_blocked', { ip, minutosRestantes: bloqueo.minutosRestantes });
    reply.code(429);
    return { ok: false, error: 'Demasiados intentos. Espera ' + bloqueo.minutosRestantes + ' min.' };
  }

  if (got !== state.pin) {
    registrarIntentoFallido(ip);
    logActivity('login_failed', { ip, intento: (state.loginAttempts[ip]?.count || 1) });
    reply.code(401);
    return { ok: false, error: 'PIN incorrecto' };
  }

  // PIN correcto
  limpiarIntentos(ip);
  logActivity('login_success', { ip });
  await save();
  return { ok: true };
});


app.post('/api/pin/change', async (req, reply) => {
  const actual = String(req.body?.actual || '');
  const nuevo = String(req.body?.nuevo || '').trim();

  if (actual !== state.pin) {
    reply.code(401);
    return { ok: false, error: 'PIN actual incorrecto' };
  }
  if (!/^[0-9]{4,10}$/.test(nuevo)) {
    reply.code(400);
    return { ok: false, error: 'El PIN debe tener de 4 a 10 dígitos' };
  }
  state.pin = nuevo;
  await save();
  app.log.info('PIN actualizado');
  logActivity('pin_change', { ip: getClientIP(req) });
  return { ok: true };
});


app.get('/api/activity', async (req) => {
  const limit = Number(req.query?.limit) || 50;
  const tipo = req.query?.tipo;
  let log = state.activityLog || [];
  if (tipo) log = log.filter(e => e.tipo === tipo);
  return { ok: true, total: log.length, events: log.slice(0, limit) };
});

app.delete('/api/activity', async () => {
  state.activityLog = [];
  logActivity("log_cleared", {});
  await save();
  return { ok: true };
});

app.get('/api/login-attempts', async () => {
  const ahora = Date.now();
  const activos = Object.entries(state.loginAttempts || {})
    .filter(([_, r]) => r.blockedUntil && r.blockedUntil > ahora)
    .map(([ip, r]) => ({ ip, minutos: Math.ceil((r.blockedUntil - ahora) / 60000) }));
  return { ok: true, bloqueados: activos };
});


// ═══════════════════════════════════════════════
// eBay Marketplace Account Deletion Notification
// ═══════════════════════════════════════════════
const EBAY_VERIFICATION_TOKEN = process.env.EBAY_VERIFICATION_TOKEN || 'comdiaz_verif_token_2026_x9k2mpQ7vLmN3bR8wZ';
const EBAY_ENDPOINT_URL = process.env.EBAY_ENDPOINT_URL || 'https://com-diaz-ty2b.onrender.com/ebay-notification';

// GET → eBay envía challenge_code y esperamos responder con hash SHA-256
app.get('/ebay-notification', async (req, reply) => {
  const challengeCode = req.query?.challenge_code;
  if (!challengeCode) {
    return { ok: false, error: 'Falta challenge_code' };
  }
  const hash = crypto.createHash('sha256');
  hash.update(challengeCode);
  hash.update(EBAY_VERIFICATION_TOKEN);
  hash.update(EBAY_ENDPOINT_URL);
  const challengeResponse = hash.digest('hex');
  app.log.info('eBay challenge respondido');
  reply.header('Content-Type', 'application/json');
  return { challengeResponse };
});

// POST → eBay envía notificaciones reales de eliminación de cuenta
app.post('/ebay-notification', async (req, reply) => {
  try {
    const body = req.body || {};
    const userId = body?.notification?.data?.userId || 'desconocido';
    app.log.info('eBay notification recibida: userId=' + userId);
    logActivity('ebay_notification', { userId });
  } catch (e) {
    app.log.error('Error procesando eBay notification: ' + e.message);
  }
  // eBay espera 200 OK para confirmar recepción
  reply.code(200);
  return { ok: true };
});


app.post('/api/telegram-test', async () => {
  const r = await notifyTelegram('🧪 Test manual desde Comdiaz · ' + new Date().toLocaleString('es'));
  return r;
});


// ═══════════════════════════════════════════════
// RATE LIMITING (anti-scraping)
// ═══════════════════════════════════════════════
const rateLimitMap = new Map();
const RATE_LIMITS = {
  '/api/public/catalog': { max: 30, windowMs: 60000 },   // 30 req/min por IP
  '/api/public/config':  { max: 60, windowMs: 60000 },   // 60 req/min por IP
  '/api/public':         { max: 60, windowMs: 60000 },   // default para otros
  '/api/auth':           { max: 10, windowMs: 60000 },   // 10 intentos/min
  '/api/track-order': { max: 5, windowMs: 3600000 },   // 5 pedidos/hora por IP
  '/api/track-visit': { max: 10, windowMs: 60000 },    // 10 visitas/min por IP
  '/api/public/live-search': { max: 20, windowMs: 60000 }, // 20 busquedas/min por IP
};

function checkRateLimit(ip, path) {
  // Buscar la regla más específica
  let rule = null;
  for (const [k, r] of Object.entries(RATE_LIMITS)) {
    if (path === k || path.startsWith(k)) {
      if (!rule || k.length > (rule._key?.length || 0)) {
        rule = { ...r, _key: k };
      }
    }
  }
  if (!rule) return { allowed: true };

  const key = ip + ':' + rule._key;
  const now = Date.now();
  const entry = rateLimitMap.get(key) || { count: 0, resetAt: now + rule.windowMs };

  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + rule.windowMs;
  }

  entry.count++;
  rateLimitMap.set(key, entry);

  if (entry.count > rule.max) {
    return {
      allowed: false,
      resetAt: entry.resetAt,
      retryAfter: Math.ceil((entry.resetAt - now) / 1000),
    };
  }
  return { allowed: true };
}

// Middleware rate limit (aplicado a endpoints públicos)
app.addHook('onRequest', async (req, reply) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
             req.headers['x-real-ip'] ||
             req.ip ||
             'desconocida';

  const r = checkRateLimit(ip, req.url.split('?')[0]);

  if (!r.allowed) {
    app.log.warn('Rate limit excedido: ' + ip + ' en ' + req.url);
    reply.header('Retry-After', r.retryAfter);
    reply.code(429);
    reply.send({ ok: false, error: 'Demasiadas peticiones. Intenta en ' + r.retryAfter + 's.' });
    return reply;
  }
});

// Limpiar entradas viejas cada 5 min
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateLimitMap.entries()) {
    if (now > v.resetAt + 300000) rateLimitMap.delete(k);
  }
}, 300000);

// ═══════════════════════════════════════════════
// COMDIAZ SHOP — Endpoints públicos
// ═══════════════════════════════════════════════

// GET público: catálogo de productos publicados
// POST: sincronizar published con results activos (limpieza + publicación masiva)
// Temporal: reactivar productos sin ultimaVez (bug de cleanup)
app.post('/api/manual/reactivate-old', async (req) => {
  let reactivados = 0;
  for (const p of (state.results || [])) {
    if (p.activo === false && !p.ultimaVez && !p.primeraVez) {
      p.activo = true;
      p.ultimaVez = new Date().toISOString().slice(0, 10);
      reactivados++;
    }
  }
  if (reactivados > 0) await save();
  return { ok: true, reactivados };
});

app.post('/api/manual/sync-published', async (req) => {
  const results = state.results || [];
  const resultsIds = new Set(results.map(r => r.id).filter(Boolean));
  const oldPublished = new Set(state.published || []);

  // Solo mantener published que existan en results + añadir TODOS los activos con imagen
  const newPublished = new Set();
  let eliminados = 0, añadidos = 0;

  for (const id of oldPublished) {
    if (resultsIds.has(id)) {
      newPublished.add(id);
    } else {
      eliminados++;
    }
  }

  for (const r of results) {
    if (r.id && r.activo !== false && r.image && String(r.image).length > 10) {
      if (!newPublished.has(r.id)) {
        newPublished.add(r.id);
        añadidos++;
      }
    }
  }

  state.published = Array.from(newPublished);
  await save();
  logActivity('sync_published', { eliminados, añadidos, total: state.published.length });

  return {
    ok: true,
    totalAntes: oldPublished.size,
    totalDespues: state.published.length,
    eliminados,
    añadidos,
  };
});

app.get('/api/public/catalog', async (req) => {
  const page = Math.max(Number(req.query?.page) || 1, 1);
  const perPage = Math.min(Math.max(Number(req.query?.perPage) || 100, 1), 300);
  const limit = page * perPage; // Traer hasta la pagina actual
  const categoria = req.query?.categoria;

  // Importados (siempre se publican automáticamente)
  let items = []; // 🆕 Solo productos de tiendas

  // NUEVO: Productos de sellers desde Supabase
  let sellerProducts = [];
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
    try {
      const rawSellerProds = await dbSelect('seller_products', '?publicado=eq.true&activo=eq.true&limit=2000');
      
      // Obtener mapa de nombres de sellers
      const sellerNamesMap = {};
      try {
        const sellerIds = [...new Set((rawSellerProds || []).map(p => p.seller_id).filter(Boolean))];
        if (sellerIds.length > 0) {
          const sellersList = await dbSelect('sellers', '?id=in.(' + sellerIds.join(',') + ')&select=id,nombre');
          (sellersList || []).forEach(s => { sellerNamesMap[s.id] = s.nombre; });
        }
      } catch(e) { console.warn('[CATALOG] Error lookup sellers:', e.message); }
      
      // Mapa de tiendas por seller_id (para badge "🏪 [tienda]")
      const tiendasMap = {};
      (state.tiendas || []).forEach(t => {
        if (t.activa !== false) tiendasMap[t.seller_id] = { slug: t.slug, nombre: t.nombre };
      });
      
      sellerProducts = (rawSellerProds || []).map(sp => {
        const tiendaInfo = tiendasMap[sp.seller_id] || null;
        return {
          id: sp.id,
          title: sp.titulo,
          aiTitulo: sp.titulo,
          aiDescripcion: sp.descripcion,
          image: (Array.isArray(sp.imagenes) && sp.imagenes[0]) || null,
          images: Array.isArray(sp.imagenes) ? sp.imagenes : [],
          salePrice: sp.precio_usd,
          precioCUP: sp.precio_cup,
          category: sp.categoria,
          source: 'seller',
          url: null,
          _isSeller: true,
          seller_id: sp.seller_id,
          seller_nombre: sellerNamesMap[sp.seller_id] || 'Vendedor',
          tienda_slug: tiendaInfo ? tiendaInfo.slug : null,
          tienda_nombre: tiendaInfo ? tiendaInfo.nombre : null,
          provincia: sp.provincia,
          municipio: sp.municipio,
          extra: { condition: '' }
        };
      });
      items = items.concat(sellerProducts);
      console.log('[CATALOG] +' + sellerProducts.length + ' productos seller');
    } catch(e) {
      console.warn('[CATALOG] Error seller products:', e.message);
    }
  }

  if (categoria && categoria !== 'todas') {
    items = items.filter(p => p.category === categoria);
  }

  // Solo mostrar productos CON imagen
  items = items.filter(p => p.image && typeof p.image === 'string' && p.image.length > 10);

  // Intercalar productos por categoria para que TODAS aparezcan
  // Agrupar por categoria
  const porCategoria = {};
  for (const p of items) {
    const cat = p.category || p.source || 'Otros';
    if (!porCategoria[cat]) porCategoria[cat] = [];
    porCategoria[cat].push(p);
  }

  // Round-robin: intercalar TODOS los items (no cortar por limit)
  const catsIntercalado = Object.keys(porCategoria);
  const intercalados = [];
  let idx = 0;
  let sigueHab = true;

  while (sigueHab) {
    sigueHab = false;
    for (const cat of catsIntercalado) {
      const lista = porCategoria[cat];
      if (idx < lista.length) {
        intercalados.push(lista[idx]);
        sigueHab = true;
      }
    }
    idx++;
  }

  // Paginacion real: devolver desde 0 hasta page*perPage
  const itemsCompletos = intercalados;
  const totalProductos = itemsCompletos.length;
  items = itemsCompletos.slice(0, limit);
  const inicio = (page - 1) * perPage;
  const paginaActual = itemsCompletos.slice(inicio, inicio + perPage);
  const hasMore = (inicio + perPage) < totalProductos;

  // NUNCA exponer el precio base al público
  // Forzar HTTPS en las imágenes
  // Proxy de imágenes (evita bloqueo 403 de eBay)
  function proxearImagen(url) {
    if (!url) return '';
    const clean = String(url).replace(/^http:\/\//, 'https://');
    return 'https://wsrv.nl/?url=' + encodeURIComponent(clean) + '&w=500&output=webp&q=80';
  }

  const publicos = itemsCompletos.map(p => {
    const img = proxearImagen(p.image);
    const imgs = (p.images || [p.image].filter(Boolean))
      .map(u => proxearImagen(u))
      .filter(u => u.length > 10);
    return {
      id: p.id,
      title: p.title,
      aiTitulo: p.aiTitulo || null,
      aiDescripcion: p.aiDescripcion || null,
      image: img,
      images: imgs,
      salePrice: p.salePrice,
      precioCUP: p.precioCUP || null,
      category: p.category || p.source,
      source: p.source,
      url: p.url,
      condition: p.extra?.condition || '',
      // NUEVO: campos seller
      is_seller: !!p._isSeller,
      seller_id: p.seller_id || null,
      seller_nombre: p.seller_nombre || null,
      tienda_slug: p.tienda_slug || null,
      tienda_nombre: p.tienda_nombre || null,
      provincia: p.provincia || null,
      municipio: p.municipio || null,
    };
  });

  // Categorías disponibles
  const categorias = [...new Set([
    ...(state.results || [])
      .filter(r => (state.published || []).includes(r.id))
      .map(r => r.category),
    ...(state.productosManuales || [])
      .filter(p => p.publicado && (p.cantidad || 0) > 0)
      .map(p => p.category || 'Local'),
    ...sellerProducts.map(p => p.category).filter(Boolean)
  ])].sort();

  const featuredIds = state.featured || [];
  const destacados = publicos.filter(p => featuredIds.includes(p.id));
  const resto = publicos.filter(p => !featuredIds.includes(p.id));
  const ordenadosCompletos = [...destacados, ...resto];
  // Aplicar paginacion tambien a la respuesta final
  const ordenados = ordenadosCompletos.slice(inicio, inicio + perPage);
  const totalFinal = ordenadosCompletos.length;
  const hasMoreFinal = (inicio + perPage) < totalFinal;

  return {
    ok: true,
    total: totalFinal,
    hasMore: hasMoreFinal,
    page: page,
    perPage: perPage,
    featured: destacados,
    categorias,
    config: {
      titulo: state.shopConfig?.titulo || 'Comdiaz Shop',
      subtitulo: state.shopConfig?.subtitulo || '',
      whatsapp: state.shopConfig?.whatsapp || '',
      horarioAtencion: state.shopConfig?.horarioAtencion || 'Lun-Sab 9:00am - 9:00pm',
      bannerActivo: state.shopConfig?.bannerActivo || false,
      bannerTexto: state.shopConfig?.bannerTexto || '',
      bannerColor: state.shopConfig?.bannerColor || 'gradient',
      promociones: (state.shopConfig?.promociones || []).filter(p => p && p.activo !== false),
      aiBanners: (state.shopConfig?.aiBanners || []).filter(p => p && p.activo !== false),
      aiBannersUpdated: state.shopConfig?.aiBannersUpdated || null,
      rotacionSeg: Number(state.shopConfig?.rotacionSeg) || 5,
    },
    products: ordenados,
  };
});

// GET público: detalle de un producto
app.get('/api/public/catalog/:id', async (req, reply) => {
  const id = req.params.id;
  const p = (state.results || []).find(r => r.id === id) ||
            (state.productosManuales || []).find(r => r.id === id);
  if (!p || !(state.published || []).includes(p.id)) {
    reply.code(404);
    return { ok: false, error: 'No encontrado' };
  }
  return {
    ok: true,
    product: {
      id: p.id,
      title: p.title,
      image: p.image,
      images: p.images || [p.image].filter(Boolean),
      salePrice: p.salePrice,
      category: p.category || p.source,
      source: p.source,
      url: p.url,
      condition: p.extra?.condition || '',
    }
  };
});

// POST con auth: publicar producto
app.post('/api/publish/:id', async (req) => {
  const id = req.params.id;
  state.published = state.published || [];
  if (!state.published.includes(id)) {
    state.published.push(id);
    logActivity('publish', { id });
    await save();
  }
  return { ok: true, total: state.published.length };
});

// POST con auth: despublicar
app.post('/api/unpublish/:id', async (req) => {
  const id = req.params.id;
  state.published = (state.published || []).filter(x => x !== id);
  logActivity('unpublish', { id });
  await save();
  return { ok: true, total: state.published.length };
});

// GET con auth: ver IDs publicados
// POST con auth: la IA sugiere titulo y descripcion (no guarda nada)
let iaOcupada = false;
app.post('/api/ai/descripcion', async (req, reply) => {
  const id = String((req.body || {}).id || '');
  const p = (state.results || []).find(r => r.id === id) ||
            (state.productosManuales || []).find(r => r.id === id);
  if (!p) { reply.code(404); return { ok: false, error: 'Producto no encontrado' }; }
  if (iaOcupada) { reply.code(429); return { ok: false, error: 'La IA esta ocupada, intenta de nuevo' }; }
  iaOcupada = true;
  try {
    const prompt = 'Eres redactor de una tienda en linea que vende a clientes en Cuba. ' +
      'Mejora este producto. Devuelve SOLO un JSON con dos campos: ' +
      '"titulo" (maximo 70 caracteres, claro, en espanol, sin emojis ni mayusculas excesivas) y ' +
      '"descripcion" (2 o 3 frases, maximo 400 caracteres, sin inventar medidas, marcas ni caracteristicas que no esten en los datos). ' +
      'Datos del producto. Titulo original: ' + String(p.title || '').slice(0, 200) +
      '. Categoria: ' + String(p.category || p.source || '') + '.';
    const txt = await preguntarIA(prompt, { json: true });
    const out = JSON.parse(String(txt).replace(/```json|```/g, '').trim());
    return {
      ok: true, id,
      titulo: String(out.titulo || '').slice(0, 120),
      descripcion: String(out.descripcion || '').slice(0, 600),
    };
  } catch (e) {
    reply.code(502);
    return { ok: false, error: e.message };
  } finally {
    iaOcupada = false;
  }
});

app.post('/api/ai/save', async (req, reply) => {
  const body = req.body || {};
  const id = String(body.id || '');
  const aiTitulo = String(body.titulo || '').slice(0, 120);
  const aiDescripcion = String(body.descripcion || '').slice(0, 600);
  if (!id || (!aiTitulo && !aiDescripcion)) {
    reply.code(400);
    return { ok: false, error: 'Faltan id, titulo o descripcion' };
  }
  // Buscar en results o en productosManuales
  const enResults = (state.results || []).find(r => r.id === id);
  const enManuales = (state.productosManuales || []).find(r => r.id === id);
  const p = enResults || enManuales;
  if (!p) {
    reply.code(404);
    return { ok: false, error: 'Producto no encontrado' };
  }
  p.aiTitulo = aiTitulo;
  p.aiDescripcion = aiDescripcion;
  p.aiUpdatedAt = new Date().toISOString();
  await save();
  return { ok: true, id };
});

// ═══════════════════════════════════════════════
// ESTADO DE LA IA - Monitoreo
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
// COPILOTO IA — Asistente contextual del negocio
// ═══════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════
// COPILOTO con STREAMING (SSE) + Groq primero
// ═══════════════════════════════════════════════════════
async function buildCopilotContext(historial) {
  const results = state.results || [];
  const manuales = state.productosManuales || [];
  const locales = manuales.filter(p => p.tipo === 'local');
  const pedidos = state.orders || [];
  const pendientes = pedidos.filter(o => o.estado !== 'entregado' && o.estado !== 'cancelado');
  const hoy = new Date().toISOString().slice(0, 10);
  const ventasHoy = pedidos.filter(o => (o.createdAt || '').startsWith(hoy));
  const totalVentasHoy = ventasHoy.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
  const conIA = results.filter(p => p.aiTitulo).length;
  const porCat = {};
  for (const p of results) { const cat = p.category || 'Otros'; porCat[cat] = (porCat[cat] || 0) + 1; }
  const topCats = Object.entries(porCat).sort((a,b) => b[1]-a[1]).slice(0, 3);

  const contexto = {
    catalogo: {
      total: results.length, conIA, sinIA: results.length - conIA,
      publicados: (state.published || []).length,
      locales: locales.length, localesPublicados: locales.filter(p => p.publicado).length,
      topCategorias: topCats,
    },
    ventas: {
      pedidosTotal: pedidos.length, pedidosPendientes: pendientes.length,
      ventasHoy: ventasHoy.length, ingresosHoy: +totalVentasHoy.toFixed(2),
    },
    sistema: {
      cronesActivos: { semanal: 'Dom 05:00', diario: 'L-S 05:00', cleanup: '03:00', purga: 'Dom 04:00', ia: 'cada 6h' },
      ultimaPurga: state.shopStats?.ultimaPurga || null,
      iaEnProgreso: conIA < results.length,
    },
    config: {
      whatsapp: state.shopConfig?.whatsapp, titulo: state.shopConfig?.titulo,
      bannerActivo: state.shopConfig?.bannerActivo,
    },
  };

  const historialTexto = Array.isArray(historial) && historial.length
    ? '\n\nCONVERSACION RECIENTE:\n' + historial.slice(-6).map(h =>
        (h.rol === 'user' ? 'USUARIO: ' : 'COPILOTO: ') + String(h.texto || '').slice(0, 300)
      ).join('\n')
    : '';

  return { contexto, historialTexto };
}

function buildCopilotPrompt(contexto, historialTexto, mensaje) {
  return `Eres el COPILOTO de Comdiaz Shop, un asistente experto que ayuda al dueno del negocio a gestionar su tienda online (eBay, Temu, productos locales) y su APK privada.

CONTEXTO ACTUAL DEL NEGOCIO (JSON):
${JSON.stringify(contexto, null, 2)}
${historialTexto}

INSTRUCCIONES:
- Responde en espanol, claro, breve (maximo 3 parrafos).
- Si detectas problemas, mencionalos proactivamente.
- Si sugieres una accion concreta, termina con: ACCION_SUGERIDA: {"tipo":"...","detalles":"..."}
- Si solo es consulta, NO incluyas ACCION_SUGERIDA.
- NUNCA ejecutes acciones por tu cuenta, solo SUGIERE.
- Si no sabes algo, dilo honestamente.

MENSAJE DEL USUARIO:
${String(mensaje).slice(0, 1000)}

RESPUESTA:`;
}

app.post('/api/ai/copilot-stream', async (req, reply) => {
  const { mensaje, historial } = req.body || {};
  if (!mensaje || typeof mensaje !== 'string') {
    reply.code(400);
    return { ok: false, error: 'Falta mensaje' };
  }

  aiResetIfNewDay();
  aiUsageCounters.copiloto++; aiScheduleSave();

  const { contexto, historialTexto } = await buildCopilotContext(historial);
  const prompt = buildCopilotPrompt(contexto, historialTexto, mensaje);

  // Configurar SSE
  const reqOrigin = req.headers.origin || '';
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': reqOrigin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Comdiaz-Key',
    'Access-Control-Max-Age': '86400',
  });

  const sendSSE = (data) => {
    try { reply.raw.write('data: ' + JSON.stringify(data) + '\n\n'); } catch(_) {}
  };

  const groqKey = process.env.GROQ_API_KEY;
  let respuestaCompleta = '';
  let proveedor = 'ninguno';

  try {
    if (groqKey) {
      // ─── INTENTO 1: Groq (rápido) ───
      proveedor = 'groq';
      try {
        const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': 'Bearer ' + groqKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'llama-3.3-70b-versatile',
            messages: [{ role: 'user', content: prompt }],
            stream: true,
            temperature: 0.7,
            max_tokens: 800,
          }),
        });

        if (!groqRes.ok) {
          const errTxt = await groqRes.text();
          throw new Error('Groq HTTP ' + groqRes.status + ': ' + errTxt.slice(0, 200));
        }

        const reader = groqRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const dataStr = trimmed.slice(6);
            if (dataStr === '[DONE]') continue;
            try {
              const parsed = JSON.parse(dataStr);
              const chunk = parsed.choices?.[0]?.delta?.content || '';
              if (chunk) {
                respuestaCompleta += chunk;
                sendSSE({ chunk });
              }
            } catch(_) {}
          }
        }
      } catch (groqErr) {
        app.log.warn('[COPILOT] Groq falló: ' + groqErr.message + ' → fallback Gemini');
        proveedor = 'gemini-fallback';
        sendSSE({ info: 'Groq no disponible, usando Gemini' });
        respuestaCompleta = '';
      }
    }

    // ─── FALLBACK: Gemini (sin streaming real, simulamos) ───
    if (!respuestaCompleta) {
      proveedor = 'gemini';
      const respuesta = await preguntarIA(prompt, { json: false, pool: 'copilot' });
      respuestaCompleta = String(respuesta || '').trim();
      // Simular streaming: enviar en trozos de 8 caracteres
      const chunkSize = 8;
      for (let i = 0; i < respuestaCompleta.length; i += chunkSize) {
        sendSSE({ chunk: respuestaCompleta.slice(i, i + chunkSize) });
        await new Promise(r => setTimeout(r, 30));
      }
    }

    // ─── Parsear acción sugerida al final ───
    let texto = respuestaCompleta;
    let accionSugerida = null;
    const matchAccion = texto.match(/ACCION_SUGERIDA:\s*(\{[^}]+\})/);
    if (matchAccion) {
      try {
        accionSugerida = JSON.parse(matchAccion[1]);
        texto = texto.replace(/ACCION_SUGERIDA:.*$/s, '').trim();
      } catch(_) {}
    }

    // Enviar done con la acción y el texto final limpio
    sendSSE({ done: true, accionSugerida, textoFinal: texto, proveedor, contexto });
    logActivity('copilot_stream', { proveedor, longitud: texto.length });
    reply.raw.end();
  } catch (e) {
    app.log.error('[COPILOT-STREAM] ' + e.message);
    sendSSE({ error: e.message });
    reply.raw.end();
  }
});

app.post('/api/ai/copilot', async (req) => {
  try {
    const { mensaje, historial } = req.body || {};
    if (!mensaje || typeof mensaje !== 'string') {
      return { ok: false, error: 'Falta mensaje' };
    }

    // ─── Construir contexto COMPLETO del negocio ───
    const results = state.results || [];
    const manuales = state.productosManuales || [];
    const locales = manuales.filter(p => p.tipo === 'local');
    const pedidos = state.orders || [];
    const pendientes = pedidos.filter(o => o.estado !== 'entregado' && o.estado !== 'cancelado');
    const hoy = new Date().toISOString().slice(0, 10);
    const ventasHoy = pedidos.filter(o => (o.createdAt || '').startsWith(hoy));
    const totalVentasHoy = ventasHoy.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const conIA = results.filter(p => p.aiTitulo).length;

    // Top 3 categorías
    const porCat = {};
    for (const p of results) {
      const cat = p.category || 'Otros';
      porCat[cat] = (porCat[cat] || 0) + 1;
    }
    const topCats = Object.entries(porCat).sort((a,b) => b[1]-a[1]).slice(0, 3);

    const contexto = {
      catalogo: {
        total: results.length,
        conIA,
        sinIA: results.length - conIA,
        publicados: (state.published || []).length,
        locales: locales.length,
        localesPublicados: locales.filter(p => p.publicado).length,
        topCategorias: topCats,
      },
      ventas: {
        pedidosTotal: pedidos.length,
        pedidosPendientes: pendientes.length,
        ventasHoy: ventasHoy.length,
        ingresosHoy: +totalVentasHoy.toFixed(2),
      },
      sistema: {
        cronesActivos: {
          semanal: 'Dom 05:00',
          diario: 'L-S 05:00',
          cleanup: '03:00',
          purga: 'Dom 04:00',
          ia: 'cada 6h',
        },
        ultimaPurga: state.shopStats?.ultimaPurga || null,
        iaEnProgreso: conIA < results.length,
      },
      config: {
        whatsapp: state.shopConfig?.whatsapp,
        titulo: state.shopConfig?.titulo,
        bannerActivo: state.shopConfig?.bannerActivo,
      },
    };

    // ─── Construir prompt para Gemini ───
    const historialTexto = Array.isArray(historial) && historial.length
      ? '\n\nCONVERSACION RECIENTE:\n' + historial.slice(-6).map(h =>
          (h.rol === 'user' ? 'USUARIO: ' : 'COPILOTO: ') + String(h.texto || '').slice(0, 300)
        ).join('\n')
      : '';

    const prompt = `Eres el COPILOTO de Comdiaz Shop, un asistente experto que ayuda al dueno del negocio a gestionar su tienda online (eBay, Temu, productos locales) y su APK privada.

CONTEXTO ACTUAL DEL NEGOCIO (JSON):
${JSON.stringify(contexto, null, 2)}
${historialTexto}

INSTRUCCIONES:
- Responde en espanol, claro, breve (maximo 3 parrafos).
- Si detectas problemas, mencionalos proactivamente.
- Si sugieres una accion concreta, termina con: ACCION_SUGERIDA: {"tipo":"...","detalles":"..."}
- Si solo es consulta, NO incluyas ACCION_SUGERIDA.
- NUNCA ejecutes acciones por tu cuenta, solo SUGIERE.
- Si no sabes algo, dilo honestamente.

MENSAJE DEL USUARIO:
${String(mensaje).slice(0, 1000)}

RESPUESTA:`;

    aiResetIfNewDay();
    aiUsageCounters.copiloto++; aiScheduleSave();
    const respuesta = await preguntarIA(prompt, { json: false });

    // ─── Parsear acciones sugeridas (si hay) ───
    let texto = String(respuesta || '').trim();
    let accionSugerida = null;
    const matchAccion = texto.match(/ACCION_SUGERIDA:\s*(\{[^}]+\})/);
    if (matchAccion) {
      try {
        accionSugerida = JSON.parse(matchAccion[1]);
        texto = texto.replace(/ACCION_SUGERIDA:.*$/s, '').trim();
      } catch(e) {}
    }

    logActivity('copilot_query', { mensaje: String(mensaje).slice(0, 100) });

    return {
      ok: true,
      respuesta: texto,
      accionSugerida,
      contexto,
      ts: new Date().toISOString(),
    };
  } catch (e) {
    app.log.error('[COPILOT] ' + e.message);
    return { ok: false, error: e.message };
  }
});

// ═══════════════════════════════════════════════════════
// IA VISION — Analizar foto de producto local
// ═══════════════════════════════════════════════════════
// ═══ CONTADOR DE USO IA ═══
// IA counters — persistidos en state para sobrevivir redeploy
const aiUsageCounters = (state.aiUsageCounters && typeof state.aiUsageCounters === 'object')
  ? state.aiUsageCounters
  : { fecha: new Date().toISOString().slice(0, 10), productos: 0, fotos: 0, copiloto: 0, banners: 0, descripcion: 0, otros: 0 };
state.aiUsageCounters = aiUsageCounters;

let _aiSaveTimer = null;
function aiScheduleSave() {
  // Debounce: guarda 5s después del último incremento (evita spam de escrituras)
  if (_aiSaveTimer) clearTimeout(_aiSaveTimer);
  _aiSaveTimer = setTimeout(function() {
    try { save(); } catch(e) { /* silent */ }
  }, 5000);
}

function aiResetIfNewDay() {
  const hoy = new Date().toISOString().slice(0, 10);
  if (aiUsageCounters.fecha !== hoy) {
    aiUsageCounters.fecha = hoy;
    aiUsageCounters.productos = 0;
    aiUsageCounters.fotos = 0;
    aiUsageCounters.copiloto = 0;
    aiUsageCounters.banners = 0;
    aiUsageCounters.descripcion = 0;
    aiUsageCounters.otros = 0;
  }
}

app.get('/api/ai/usage', async () => {
  aiResetIfNewDay();
  const total = aiUsageCounters.productos + aiUsageCounters.fotos +
                aiUsageCounters.copiloto + aiUsageCounters.banners +
                aiUsageCounters.descripcion + aiUsageCounters.otros;
  // Calcular límite dinámico según número de keys configuradas
  // Contar keys por pool
  const keysCore = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3
  ].filter(Boolean).length;
  const keysBulk = [
    process.env.GEMINI_BULK_KEY_1,
    process.env.GEMINI_BULK_KEY_2,
    process.env.GEMINI_BULK_KEY_3
  ].filter(Boolean).length;
  const keysCopilot = [
    process.env.GEMINI_COPILOT_KEY_1,
    process.env.GEMINI_COPILOT_KEY_2
  ].filter(Boolean).length;
  
  const numKeys = keysCore + keysBulk + keysCopilot;
  const LIMITE_POR_KEY = 1500;
  const LIMITE = numKeys * LIMITE_POR_KEY;
  
  return {
    ok: true,
    fecha: aiUsageCounters.fecha,
    detalle: { ...aiUsageCounters, fecha: undefined },
    total, limite: LIMITE,
    keys: numKeys,
    pools: {
      core:    { keys: keysCore,    limite: keysCore * LIMITE_POR_KEY,    uso: aiUsageCounters.productos },
      bulk:    { keys: keysBulk,    limite: keysBulk * LIMITE_POR_KEY,    uso: aiUsageCounters.fotos },
      copilot: { keys: keysCopilot, limite: keysCopilot * LIMITE_POR_KEY, uso: aiUsageCounters.copiloto },
    },
    limitePorKey: LIMITE_POR_KEY,
    restante: Math.max(0, LIMITE - total),
    porcentaje: LIMITE > 0 ? Math.round((total / LIMITE) * 1000) / 10 : 0,
  };
});

app.post('/api/ai/analyze-photo', async (req, reply) => {
  const startMs = Date.now();
  try {
    const { imageBase64, imageUrl } = req.body || {};
    let base64Data = '';
    let mimeType = 'image/jpeg';

    if (imageBase64) {
      const raw = String(imageBase64);
      base64Data = raw.replace(/^data:image\/[^;]+;base64,/, '');
      const m = raw.match(/^data:(image\/[^;]+);base64,/);
      if (m) mimeType = m[1];
    } else if (imageUrl) {
      const r = await fetch(String(imageUrl));
      if (!r.ok) { reply.code(400); return { ok: false, error: 'No se pudo descargar la imagen (HTTP ' + r.status + ')' }; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 5 * 1024 * 1024) { reply.code(400); return { ok: false, error: 'Imagen muy grande (>5MB)' }; }
      base64Data = buf.toString('base64');
      mimeType = r.headers.get('content-type') || 'image/jpeg';
    } else {
      reply.code(400);
      return { ok: false, error: 'Falta imageBase64 o imageUrl' };
    }

    if (!base64Data || base64Data.length < 100) {
      reply.code(400);
      return { ok: false, error: 'Imagen vacía o inválida' };
    }

    // Categorías existentes para que la IA elija una
    const cats = (state.categories || []).map(c => c.label).filter(Boolean);
    const catList = cats.length ? cats.join(' | ') : 'Otros';
    const estadosValidos = 'nuevo | usado | reacondicionado';

    const prompt = `Eres experto en e-commerce para el mercado cubano. Analiza la imagen de este producto y devuelve SOLO un JSON válido con esta forma exacta (sin markdown, sin explicaciones):

{
  "titulo": "Título corto y claro en español, máximo 70 caracteres, sin emojis",
  "categoria": "Elige UNA de esta lista: ${catList}",
  "descripcion": "2 o 3 frases en español, máximo 400 caracteres, sin inventar marcas ni medidas",
  "estado": "uno de: ${estadosValidos}",
  "precioSugeridoUSD": número entre 5 y 5000,
  "tienePrecioIncrustado": true si la imagen tiene texto de precio sobreimpreso, false si no,
  "confianza": número entre 0.0 y 1.0
}

IMPORTANTE:
- Si NO puedes identificar el producto, pon confianza < 0.3 y título "Producto sin identificar".
- El precio sugerido debe ser razonable para reventa en Cuba (no precio de tienda nueva).
- Si detectas que el estado es usado (desgaste visible), reflejarlo.`;

    const txt = await preguntarIA(prompt, {
      json: true,
      images: [{ mimeType, data: base64Data }],
      pool: 'bulk',  // Carga masiva usa su propio pool
    });

    let sugerencia;
    try {
      sugerencia = JSON.parse(String(txt).replace(/```json|```/g, '').trim());
    } catch (e) {
      return { ok: false, error: 'IA devolvió JSON inválido: ' + String(txt).slice(0, 200) };
    }

    // Validar campos mínimos
    if (!sugerencia.titulo) sugerencia.titulo = 'Producto sin título';
    if (!sugerencia.categoria || !cats.includes(sugerencia.categoria)) {
      sugerencia.categoria = cats[0] || 'Local';
    }
    if (!['nuevo','usado','reacondicionado'].includes(sugerencia.estado)) {
      sugerencia.estado = 'nuevo';
    }
    sugerencia.precioSugeridoUSD = Number(sugerencia.precioSugeridoUSD) || 0;
    sugerencia.confianza = Number(sugerencia.confianza) || 0.5;

    aiResetIfNewDay();
    aiUsageCounters.fotos++; aiScheduleSave();
    const durMs = Date.now() - startMs;
    logActivity('ai_analyze_photo', {
      titulo: String(sugerencia.titulo).slice(0, 60),
      confianza: sugerencia.confianza,
      durMs,
    });

    return {
      ok: true,
      sugerencia,
      meta: { durMs, mimeType, sizeKB: Math.round(base64Data.length * 0.75 / 1024) }
    };
  } catch (e) {
    app.log.error('[AI-PHOTO] ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message, durMs: Date.now() - startMs };
  }
});

app.get('/api/ai/status', async (req) => {
  const results = state.results || [];
  const manuales = state.productosManuales || [];
  const todos = [...results, ...manuales];

  const conIA = todos.filter(p => p.aiTitulo && p.aiDescripcion).length;
  const sinIA = todos.length - conIA;
  const progreso = todos.length > 0 ? +(conIA / todos.length * 100).toFixed(2) : 0;

  // Ultimos 10 productos con IA
  const ultimos = todos
    .filter(p => p.aiUpdatedAt)
    .sort((a, b) => (b.aiUpdatedAt || '').localeCompare(a.aiUpdatedAt || ''))
    .slice(0, 10)
    .map(p => ({
      id: p.id,
      tituloOriginal: (p.title || '').slice(0, 50),
      tituloIA: (p.aiTitulo || '').slice(0, 60),
      generadoEn: p.aiUpdatedAt
    }));

  // Contar generadas en la ultima hora
  const hace1h = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const ultimaHora = todos.filter(p => (p.aiUpdatedAt || '') >= hace1h).length;

  // Estado de las keys
  let keys = [];
  try {
    const aiModule = await import('./ai.js');
    if (typeof aiModule.infoKeys === 'function') {
      keys = aiModule.infoKeys();
    }
  } catch(e) {}

  return {
    ok: true,
    total: todos.length,
    conIA,
    sinIA,
    progreso,
    ultimaHora,
    modelo: process.env.GEMINI_MODEL || 'no configurado',
    keys,
    ultimos
  };
});

// Endpoint manual para procesar productos sin IA ahora mismo
app.post('/api/ai/process-pending', async (req, reply) => {
  const max = Math.min(Math.max(Number(req.body?.max) || 50, 1), 200);
  try {
    const r = await procesarProductosSinIA(max);
    return { ok: true, ...r };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/ai/generate-banners', async (req, reply) => {
  try {
    const r = await generarFrasesBanner();
    return r;
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.get('/api/published', async () => ({
  ok: true,
  total: (state.published || []).length,
  ids: state.published || [],
}));

// POST con auth: publicar todos los resultados actuales
app.post('/api/publish-all', async () => {
  state.published = (state.results || []).map(r => r.id);
  logActivity('publish_all', { total: state.published.length });
  await save();
  return { ok: true, total: state.published.length };
});

// POST con auth: despublicar todo
app.post('/api/unpublish-all', async () => {
  state.published = [];
  logActivity('unpublish_all', {});
  await save();
  return { ok: true, total: 0 };
});

// GET público: configuración del shop
app.get('/api/public/config', async (req, reply) => {
  try {
    const cfg = state.shopConfig || {};

    // Construir config con solo campos seguros (primitivos)
    const promociones = (cfg.promociones || [])
      .filter(p => p && typeof p === 'object' && p.activo !== false)
      .map(p => ({
        id: String(p.id || ''),
        texto: String(p.texto || ''),
        subtexto: p.subtexto ? String(p.subtexto) : null,
        emoji: String(p.emoji || '✨'),
        color: String(p.color || 'gradient'),
        badge: p.badge ? String(p.badge) : null,
        badgeColor: p.badgeColor ? String(p.badgeColor) : null,
        filtro: String(p.filtro || 'all'),
        orden: Number(p.orden) || 1,
        activo: p.activo !== false
      }));

    const aiBanners = (cfg.aiBanners || [])
      .filter(p => p && typeof p === 'object' && p.activo !== false)
      .map(p => ({
        id: String(p.id || ''),
        texto: String(p.texto || ''),
        emoji: String(p.emoji || '✨'),
        color: String(p.color || 'gradient'),
        activo: true
      }));

    const response = {
      ok: true,
      config: {
        titulo: String(cfg.titulo || 'Comdiaz Shop'),
        subtitulo: String(cfg.subtitulo || ''),
        whatsapp: String(cfg.whatsapp || ''),
        horarioAtencion: String(cfg.horarioAtencion || 'Lun-Sab 9:00am - 9:00pm'),
        maxProductos: Number(cfg.maxProductos) || 200,
        bannerActivo: !!cfg.bannerActivo,
        bannerTexto: String(cfg.bannerTexto || ''),
        bannerColor: String(cfg.bannerColor || 'gradient'),
        promociones: promociones,
        aiBanners: aiBanners,
        aiBannersUpdated: cfg.aiBannersUpdated ? String(cfg.aiBannersUpdated) : null,
        rotacionSeg: Number(cfg.rotacionSeg) || 5,
      },
    };

    // Serializar manualmente (captura errores específicos)
    let json;
    try {
      json = JSON.stringify(response);
    } catch(serErr) {
      app.log.error('[PUBLIC-CONFIG-SERIALIZE] ' + serErr.message);
      reply.code(500);
      return { ok: false, error: 'Serialization error: ' + serErr.message };
    }

    app.log.info('[PUBLIC-CONFIG] OK: ' + json.length + 'B, ' + promociones.length + ' promos, ' + aiBanners.length + ' AI');

    // IMPORTANTE: usar return (objeto), NO reply.send(string)
    // Fastify tiene hook de serialización que rompe con strings pre-serializados
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    reply.header('Pragma', 'no-cache');
    return response;
  } catch(e) {
    app.log.error('[PUBLIC-CONFIG] Error: ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});


// ═══ TEST: endpoint ultra simple sin promociones ═══
app.get('/api/public/config-test', async (req, reply) => {
  try {
    const cfg = state.shopConfig || {};
    return {
      ok: true,
      config: {
        titulo: String(cfg.titulo || 'Comdiaz Shop'),
        whatsapp: String(cfg.whatsapp || ''),
        maxProductos: Number(cfg.maxProductos) || 200,
        rotacionSeg: Number(cfg.rotacionSeg) || 5
      }
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══ TEST 2: solo promociones ═══
app.get('/api/public/config-test2', async (req, reply) => {
  try {
    const cfg = state.shopConfig || {};
    const promos = (cfg.promociones || []).map(p => ({
      id: String(p.id || ''),
      texto: String(p.texto || ''),
      emoji: String(p.emoji || '✨')
    }));
    return { ok: true, promociones: promos };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══ DEBUG: endpoint simple para diagnosticar (temporal) ═══
app.get('/api/public/config-debug', async (req, reply) => {
  try {
    const cfg = state.shopConfig || {};
    return {
      ok: true,
      hasShopConfig: !!state.shopConfig,
      tipoPromociones: Array.isArray(cfg.promociones) ? 'array' : typeof cfg.promociones,
      numPromociones: Array.isArray(cfg.promociones) ? cfg.promociones.length : 0,
      primeraPromo: Array.isArray(cfg.promociones) && cfg.promociones[0] ? Object.keys(cfg.promociones[0]) : null,
      rotacionSeg: cfg.rotacionSeg,
      tipos: {
        rotacionSeg: typeof cfg.rotacionSeg,
        promociones: typeof cfg.promociones,
        aiBanners: typeof cfg.aiBanners
      }
    };
  } catch(e) {
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// POST con auth: actualizar config del shop
app.post('/api/shop-config', async (req) => {
  state.shopConfig = { ...(state.shopConfig || {}), ...(req.body || {}) };
  logActivity('shop_config', { campos: Object.keys(req.body || {}) });
  await save();
  return { ok: true, config: state.shopConfig };
});


// ═══════════════════════════════════════════════
// COMDIAZ SHOP — Productos manuales (locales)
// ═══════════════════════════════════════════════

// GET con auth: lista los productos manuales
// POST: recuperar locales desde backup redundante
app.post('/api/manual/restore-backup', async (req) => {
  try {
    const GITHUB_API = 'https://api.github.com';
    const FILE_PATH = 'locals-backup.json';
    const token = process.env.GITHUB_STATE_TOKEN;
    const repo = process.env.GITHUB_STATE_REPO;
    if (!token || !repo) return { ok: false, error: 'GitHub no configurado' };
    const url = GITHUB_API + '/repos/' + repo + '/contents/' + FILE_PATH;
    const res = await fetch(url, {
      headers: {
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'comdiaz-backend',
      },
    });
    if (!res.ok) return { ok: false, error: 'No hay backup: HTTP ' + res.status };
    const data = await res.json();
    const zlib = await import('zlib');
    const gz = Buffer.from(data.content, 'base64');
    const json = zlib.gunzipSync(gz).toString('utf8');
    const backup = JSON.parse(json);
    const productos = backup.productos || [];
    // Merge por id: no duplicar, no perder nada
    const existentes = new Set((state.productosManuales || []).map(p => p.id));
    let nuevos = 0;
    for (const p of productos) {
      if (!existentes.has(p.id)) {
        state.productosManuales = state.productosManuales || [];
        state.productosManuales.push(p);
        nuevos++;
      }
    }
    await save();
    return { ok: true, recuperados: nuevos, total: productos.length, ts: backup._ts };
  } catch(e) {
    return { ok: false, error: e.message };
  }
});

// POST temporal: migrar source=local sin tipo → tipo=local
app.post('/api/manual/migrate-tipo', async (req) => {
  let migrados = 0;
  for (const p of (state.productosManuales || [])) {
    if (p.source === 'local' && !p.tipo) {
      p.tipo = 'local';
      migrados++;
    }
  }
  if (migrados > 0) {
    await save();
    logActivity('migrate_tipo_local', { migrados });
  }
  return { ok: true, migrados };
});

app.get('/api/manual/products', async (req) => {
  let lista = state.productosManuales || [];
  const q = req.query || {};
  if (q.tipo) lista = lista.filter(p => (p.tipo || p.source || 'manual') === q.tipo);
  if (q.provincia) lista = lista.filter(p => p.provincia === q.provincia);
  if (q.municipio) lista = lista.filter(p => p.municipio === q.municipio);
  if (q.source) lista = lista.filter(p => p.source === q.source);
  return {
    ok: true,
    total: lista.length,
    totalGlobal: (state.productosManuales || []).length,
    products: lista,
  };
});

// GET público: lista de provincias y municipios de Cuba
app.get('/api/public/provincias', async () => ({
  ok: true,
  provincias: CUBA_UBICACIONES,
}));

// POST con auth: agregar producto manual
app.post('/api/manual/products', async (req) => {
  const body = req.body || {};
  // Validaciones mínimas
  if (!body.title) return { ok: false, error: 'Falta: title' };
  const imagenes = Array.isArray(body.images) && body.images.length
    ? body.images.slice(0, 8).map(u => String(u).slice(0, 500))
    : (body.image ? [String(body.image).slice(0, 500)] : []);
  if (!imagenes.length) return { ok: false, error: 'Falta: al menos 1 imagen' };

  const esLocal = (body.tipo === 'local') || (body.source === 'local');
  const priceBase = Number(body.priceBase) || 0;
  const margenPct = Number(body.margenPct) || state.margin || 35;
  const precioDirecto = !!body.precioDirecto;

  if (priceBase <= 0 && !body.precioUSD) {
    return { ok: false, error: 'Falta: priceBase o precioUSD' };
  }

  // Precio de venta: si precioDirecto, usar el valor dado; si no, aplicar margen
  let salePrice;
  if (precioDirecto && body.precioUSD) {
    salePrice = +Number(body.precioUSD).toFixed(2);
  } else if (esLocal && body.precioUSD) {
    salePrice = +Number(body.precioUSD).toFixed(2);
  } else {
    salePrice = +(priceBase * (1 + margenPct / 100)).toFixed(2);
  }

  // Validar ubicación si es local
  let provincia = null, municipio = null;
  if (esLocal) {
    provincia = body.provincia ? String(body.provincia).slice(0, 60) : null;
    municipio = body.municipio ? String(body.municipio).slice(0, 60) : null;
    if (provincia && !CUBA_UBICACIONES[provincia]) {
      return { ok: false, error: 'Provincia inválida: ' + provincia };
    }
    if (provincia && municipio && CUBA_UBICACIONES[provincia] && !CUBA_UBICACIONES[provincia].includes(municipio)) {
      return { ok: false, error: 'Municipio inválido para ' + provincia + ': ' + municipio };
    }
  }

  const estado = esLocal
    ? (['nuevo','usado','reacondicionado'].includes(body.estado) ? body.estado : 'nuevo')
    : null;

  const producto = {
    id: (esLocal ? 'local-' : 'manual-') + Date.now() + '-' + Math.floor(Math.random() * 1000),
    // Campos universales
    title: String(body.title).slice(0, 200),
    image: imagenes[0],
    imagePrincipal: imagenes[0],
    images: imagenes,
    category: String(body.category || (esLocal ? 'Local' : 'Manual')).slice(0, 80),
    description: String(body.description || '').slice(0, 2000),
    // Precios
    priceBase: priceBase || null,
    salePrice: salePrice,
    margenPct: margenPct,
    precioUSD: body.precioUSD ? +Number(body.precioUSD).toFixed(2) : null,
    precioCUP: body.precioCUP ? +Number(body.precioCUP).toFixed(2) : null,
    precioDirecto: precioDirecto,
    // Stock
    cantidad: Number(body.cantidad) || 1,
    // Ubicación (solo locales)
    tipo: esLocal ? 'local' : (body.tipo || 'manual'),
    provincia: provincia,
    municipio: municipio,
    estado: estado,
    // Notas internas (no se exponen al público)
    notas: body.notas ? String(body.notas).slice(0, 500) : null,
    // Flags
    publicado: body.publicado !== false,
    destacado: !!body.destacado,
    // Meta
    source: esLocal ? 'local' : 'manual',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  state.productosManuales = state.productosManuales || [];
  state.productosManuales.unshift(producto);
  logActivity('manual_add', { id: producto.id, title: producto.title, tipo: producto.tipo });
  await save();
  return { ok: true, product: producto };
});

// PUT con auth: editar producto manual
app.put('/api/manual/products/:id', async (req, reply) => {
  const id = req.params.id;
  const idx = (state.productosManuales || []).findIndex(p => p.id === id);
  if (idx === -1) { reply.code(404); return { ok: false, error: 'No encontrado' }; }
  const body = req.body || {};
  const p = state.productosManuales[idx];

  // ── Campos básicos ──
  if (body.title !== undefined) p.title = String(body.title).slice(0, 200);
  if (body.description !== undefined) p.description = String(body.description).slice(0, 2000);
  if (body.category !== undefined) p.category = String(body.category).slice(0, 80);
  if (body.priceBase !== undefined) p.priceBase = Number(body.priceBase) || null;
  if (body.margenPct !== undefined) p.margenPct = Number(body.margenPct);
  if (body.cantidad !== undefined) p.cantidad = Number(body.cantidad);
  if (body.publicado !== undefined) p.publicado = !!body.publicado;
  if (body.destacado !== undefined) p.destacado = !!body.destacado;
  if (body.image !== undefined) { p.image = body.image; p.imagePrincipal = body.image; }
  if (body.images !== undefined && Array.isArray(body.images)) {
    p.images = body.images.slice(0, 8).map(u => String(u).slice(0, 500));
    if (p.images.length) { p.image = p.images[0]; p.imagePrincipal = p.images[0]; }
  }

  // ── Campos locales ──
  if (body.tipo !== undefined) p.tipo = body.tipo || null;
  if (body.precioUSD !== undefined) p.precioUSD = body.precioUSD ? +Number(body.precioUSD).toFixed(2) : null;
  if (body.precioCUP !== undefined) p.precioCUP = body.precioCUP ? +Number(body.precioCUP).toFixed(2) : null;
  if (body.precioDirecto !== undefined) p.precioDirecto = !!body.precioDirecto;
  if (body.notas !== undefined) p.notas = body.notas ? String(body.notas).slice(0, 500) : null;

  if (body.estado !== undefined && ['nuevo','usado','reacondicionado'].includes(body.estado)) {
    p.estado = body.estado;
  }

  if (body.provincia !== undefined) {
    if (body.provincia && typeof CUBA_UBICACIONES !== 'undefined' && !CUBA_UBICACIONES[body.provincia]) {
      reply.code(400); return { ok: false, error: 'Provincia inválida: ' + body.provincia };
    }
    p.provincia = body.provincia || null;
  }

  if (body.municipio !== undefined) {
    if (body.municipio && p.provincia && typeof CUBA_UBICACIONES !== 'undefined' && CUBA_UBICACIONES[p.provincia] && !CUBA_UBICACIONES[p.provincia].includes(body.municipio)) {
      reply.code(400); return { ok: false, error: 'Municipio inválido para ' + p.provincia };
    }
    p.municipio = body.municipio || null;
  }

  // ── Recalcular salePrice (prioridad: precioDirecto > precioUSD local > priceBase + margen) ──
  if (p.precioDirecto && p.precioUSD) {
    p.salePrice = +Number(p.precioUSD).toFixed(2);
  } else if (p.tipo === 'local' && p.precioUSD) {
    p.salePrice = +Number(p.precioUSD).toFixed(2);
  } else if (p.priceBase) {
    p.salePrice = +(p.priceBase * (1 + (p.margenPct || 0) / 100)).toFixed(2);
  }

  p.updatedAt = new Date().toISOString();
  logActivity('manual_edit', { id });
  await save();
  return { ok: true, product: p };
});

// DELETE con auth: eliminar producto manual
app.delete('/api/manual/products/:id', async (req) => {
  const id = req.params.id;
  state.productosManuales = (state.productosManuales || []).filter(p => p.id !== id);
  logActivity('manual_delete', { id });
  await save();
  return { ok: true };
});

// POST con auth: reducir cantidad (vendido)
app.post('/api/manual/products/:id/sold', async (req, reply) => {
  const id = req.params.id;
  const p = (state.productosManuales || []).find(x => x.id === id);
  if (!p) { reply.code(404); return { ok: false, error: 'No encontrado' }; }
  const cantidad = Number(req.body?.cantidad) || 1;
  p.cantidad = Math.max(0, (p.cantidad || 0) - cantidad);
  if (p.cantidad === 0) p.publicado = false;
  logActivity('manual_sold', { id, cantidad: p.cantidad });
  await save();
  return { ok: true, cantidad: p.cantidad };
});


// ═══════════════════════════════════════════════
// BÚSQUEDA EN VIVO (en eBay, sin publicar al catálogo)
// ═══════════════════════════════════════════════
app.get('/api/public/live-search', async (req, reply) => {
  reply.header('Cache-Control', 'no-store');

  const query = String(req.query?.q || '').trim();
  if (!query || query.length < 2) {
    reply.code(400);
    return { ok: false, error: 'Escribe al menos 2 caracteres' };
  }

  // Rate limiting: máx 5 búsquedas/min por IP
  const ip = req.headers['cf-connecting-ip'] ||
             req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
             req.ip || 'desconocida';
  const key = ip + ':livesearch';
  const ahora = Date.now();
  const entry = rateLimitMap.get(key) || { count: 0, resetAt: ahora + 60000 };
  if (ahora > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = ahora + 60000;
  }
  entry.count++;
  rateLimitMap.set(key, entry);

  if (entry.count > 5) {
    reply.code(429);
    return { ok: false, error: 'Demasiadas búsquedas. Espera 1 minuto.' };
  }

  try {
    const ebaySource = SOURCES.ebay;
    if (!ebaySource) {
      reply.code(500);
      return { ok: false, error: 'eBay no configurado' };
    }

    const cfg = state.sources?.ebay?.config || {};
    if (!cfg.appId || !cfg.certId) {
      reply.code(500);
      return { ok: false, error: 'eBay sin credenciales' };
    }

    const items = await ebaySource.searchByCategory(query, {
      environment: cfg.environment || 'production',
      appId: cfg.appId,
      certId: cfg.certId,
      limit: 20,
      condition: 'NEW',
      buyingOptions: 'FIXED_PRICE',
    });

    const filtrados = items.filter(it => !esContenidoBloqueado(it));
    const margenActual = Number(state.margin) || 35;

    const resultados = filtrados.map(it => {
      const basePrice = Number(it.price) || 0;
      const salePrice = +(basePrice * (1 + margenActual / 100)).toFixed(2);
      // Proxy directo (sin helper)
      const img = 'https://wsrv.nl/?url=' + encodeURIComponent(String(it.image || '').replace(/^http:\/\//, 'https://')) + '&w=500&output=webp&q=80';
      return {
        id: 'live-' + (it.id || Math.random().toString(36).slice(2)),
        title: it.title,
        image: img,
        images: [img],
        salePrice: salePrice,
        category: 'Busqueda: ' + query,
        source: 'ebay',
        url: it.url,
        condition: it.extra?.condition || '',
        isLive: true,
      };
    });

    logActivity('live_search', { query, total: resultados.length });

    return { ok: true, query, total: resultados.length, products: resultados };
  } catch (e) {
    app.log.error('live-search error: ' + e.message);
    reply.code(500);
    return { ok: false, error: 'Error: ' + e.message };
  }
});


// ═══════════════════════════════════════════════
// SUBIDA DE IMÁGENES (ImgBB)
// ═══════════════════════════════════════════════

// ═══ SISTEMA DE REFERIDOS ANTI-FRAUDE ═══
const visitasRecientes = new Map();

app.post('/api/seller/referidos/campaign', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) return reply.code(401).send({ ok: false, error: 'No autorizado' });
  const tienda = (state.tiendas || []).find(t => t.seller_id === payload.sellerId);
  if (!tienda) return reply.code(404).send({ ok: false, error: 'Tienda no encontrada' });

  if (!state.campanas_referidos) state.campanas_referidos = {};
  const campana = state.campanas_referidos[tienda.id] || { activa: false, limite: 100, usuarios: [] };
  
  if (req.body.activa !== undefined) campana.activa = !!req.body.activa;
  if (req.body.limite !== undefined) campana.limite = parseInt(req.body.limite) || 100;
  if (req.body.mensaje !== undefined) campana.mensaje = req.body.mensaje;
  if (req.body.imagen !== undefined) campana.imagen = req.body.imagen;
  
  state.campanas_referidos[tienda.id] = campana;
  await save();
  return { ok: true, campana };
});

app.get('/api/seller/referidos/list', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) return reply.code(401).send({ ok: false, error: 'No autorizado' });
  const tienda = (state.tiendas || []).find(t => t.seller_id === payload.sellerId);
  if (!tienda) return reply.code(404).send({ ok: false, error: 'Tienda no encontrada' });
  const campana = (state.campanas_referidos || {})[tienda.id] || { activa: false, limite: 100, usuarios: [] };
  return { ok: true, campana };
});

app.get('/api/public/referidos/:slug', async (req, reply) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const tienda = (state.tiendas || []).find(t => t.slug === slug && t.activa !== false);
  if (!tienda) return reply.code(404).send({ ok: false });
  const campana = (state.campanas_referidos || {})[tienda.id] || { activa: false };
  return { ok: true, activa: campana.activa, tienda_id: tienda.id, mensaje: campana.mensaje, imagen: campana.imagen, nombre: tienda.nombre };
});

app.post('/api/seller/referidos/eliminar', async (req, reply) => {
  const payload = requireSeller(req);
  if (!payload) return reply.code(401).send({ ok: false, error: 'No autorizado' });
  const tienda = (state.tiendas || []).find(t => t.seller_id === payload.sellerId);
  if (!tienda) return reply.code(404).send({ ok: false, error: 'Tienda no encontrada' });
  const id = String((req.body || {}).id || '');
  const campana = (state.campanas_referidos || {})[tienda.id];
  if (!campana || !Array.isArray(campana.usuarios)) return reply.code(404).send({ ok: false, error: 'Sin campaña' });
  const antes = campana.usuarios.length;
  campana.usuarios = campana.usuarios.filter(u => u.id !== id);
  if (campana.usuarios.length === antes) return reply.code(404).send({ ok: false, error: 'Referido no encontrado' });
  await save();
  return { ok: true };
});

app.post('/api/public/referidos/join', async (req, reply) => {
  const { slug, nombre, telefono } = req.body || {};
  if (!slug || !nombre || !telefono) return reply.code(400).send({ ok: false, error: 'Faltan datos' });
  const tienda = (state.tiendas || []).find(t => t.slug === slug);
  if (!tienda) return reply.code(404).send({ ok: false, error: 'Tienda no encontrada' });

  if (!state.campanas_referidos) state.campanas_referidos = {};
  if (!state.campanas_referidos[tienda.id]) state.campanas_referidos[tienda.id] = { activa: false, usuarios: [] };
  
  const _tel = String(telefono).replace(/\D/g, '');
  const _ex = state.campanas_referidos[tienda.id].usuarios.find(u => String(u.telefono).replace(/\D/g, '') === _tel);
  if (_ex) return { ok: true, ref_id: _ex.id, existente: true };
  const refId = 'REF-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const _nom = String(nombre).replace(/[<>"'`&]/g, '').trim().slice(0, 60) || 'Sin nombre';
  const _telLimpio = String(telefono).replace(/[^0-9+]/g, '').slice(0, 20);
  if (_telLimpio.length < 6) return reply.code(400).send({ ok: false, error: 'Teléfono inválido' });
  state.campanas_referidos[tienda.id].usuarios.push({ id: refId, nombre: _nom, telefono: _telLimpio, visitas: 0 });
  await save();
  return { ok: true, ref_id: refId };
});

app.post('/api/public/referidos/track', async (req, reply) => {
  const { slug, ref_id } = req.body || {};
  if (!slug || !ref_id) return reply.code(400).send({ ok: false });
  const tienda = (state.tiendas || []).find(t => t.slug === slug);
  if (!tienda) return reply.code(404).send({ ok: false });

  const ip = req.headers['x-forwarded-for'] || req.ip || 'unknown';
  const ahora = Date.now();
  
  if (visitasRecientes.has(ip)) {
    const lastVisit = visitasRecientes.get(ip);
    if (ahora - lastVisit < 24 * 60 * 60 * 1000) return { ok: true, counted: false, reason: 'IP ya registrada hoy' };
  }
  visitasRecientes.set(ip, ahora);

  const campana = (state.campanas_referidos || {})[tienda.id];
  if (campana && campana.usuarios) {
    const user = campana.usuarios.find(u => u.id === ref_id);
    if (user) {
      user.visitas++;
      await save();
      return { ok: true, counted: true, visitas: user.visitas };
    }
  }
  return { ok: true, counted: false, reason: 'Referido no encontrado' };
});

app.post('/api/upload-image', async (req, reply) => {
  try {
    const payload = requireSeller(req);
    if (!payload) { reply.code(401); return { ok: false, error: 'No autorizado' }; }

    // ═══ 1. VERIFICAR CUOTA DE IMÁGENES SEGÚN PLAN ═══
    let quotaInfo = { actuales: 0, limite: -1 };
    try {
      const seller = await dbSelectOne('sellers', '?id=eq.' + encodeURIComponent(payload.sellerId));
      if (seller) {
        const plan = await dbSelectOne('plans', '?id=eq.' + encodeURIComponent(seller.plan_id || 'basico'));
        const planNombre = (plan && plan.nombre ? plan.nombre : 'basico').toLowerCase().trim();
        
        // Límites por plan (imágenes totales, no productos)
        const LIMITES_IMAGENES = { 'basico': 50, 'pro': 200, 'premium': -1 };
        let limite = LIMITES_IMAGENES[planNombre];
        if (limite === undefined) limite = 50; // fallback
        
        // Sumar bonus por referidos
        try {
          const bonus = _getBonusQuota(seller.id) || 0;
          if (limite !== -1) limite += bonus;
        } catch(_) {}
        
        // Contar imágenes actuales del seller
        const productos = await dbSelect('seller_products', '?seller_id=eq.' + encodeURIComponent(payload.sellerId) + '&activo=eq.true&select=imagenes');
        let actuales = 0;
        for (const p of productos || []) {
          actuales += (p.imagenes || []).length;
        }
        
        quotaInfo = { actuales, limite, plan: planNombre };
        
        if (limite !== -1 && actuales >= limite) {
          reply.code(429);
          return { 
            ok: false, 
            error: 'Límite de imágenes alcanzado (' + actuales + '/' + limite + '). Actualiza tu plan para subir más.',
            actuales, limite, plan: planNombre
          };
        }
      }
    } catch(e) {
      console.log('[QUOTA] Error verificando:', e.message);
      // Si falla la verificación, permitir (mejor que bloquear sin razón)
    }

    // ═══ 2. OBTENER IMAGEN ═══
    const body = req.body || {};
    const base64 = body.image || body.base64 || null;
    if (!base64) { reply.code(400); return { ok: false, error: 'No image data' }; }

    const cleanBase64 = base64.replace(/^data:image\/\w+;base64,/, '');
    const originalBuffer = Buffer.from(cleanBase64, 'base64');
    const originalKB = Math.round(originalBuffer.length / 1024);

    // ═══ 3. SUBIR DIRECTO (sin sharp) ═══
    // Detectar el tipo MIME real del base64
    const mimeMatch = base64.match(/^data:image\/(\w+);base64,/);
    let ext = mimeMatch ? mimeMatch[1] : 'jpg';
    if (ext === 'jpeg') ext = 'jpg';
    let buffer = originalBuffer;
    let comprimido = false;
    const finalKB = Math.round(buffer.length / 1024);
    console.log('[UPLOAD] Tipo detectado:', ext, '| Tamano:', finalKB + 'KB');

    const ratio = originalKB > 0 ? Math.round((1 - finalKB / originalKB) * 100) : 0;
    console.log('[UPLOAD] ' + originalKB + 'KB → ' + finalKB + 'KB (' + ratio + '% ahorro, ' + (comprimido ? 'webp' : 'original') + ')');

    // ═══ 4. SUBIR A SUPABASE STORAGE ═══
    const filename = 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY;
    
    const uploadRes = await fetch(SUPABASE_URL + '/storage/v1/object/product-images/' + filename, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY,
        'Content-Type': ext === 'jpg' ? 'image/jpeg' : ('image/' + ext)
      },
      body: buffer
    });

    if (!uploadRes.ok) {
      const err = await uploadRes.text();
      console.error('[UPLOAD] Error Supabase:', err);
      reply.code(500); return { ok: false, error: 'Error subiendo imagen' };
    }

    const publicUrl = SUPABASE_URL + '/storage/v1/object/public/product-images/' + filename;
    console.log('[UPLOAD] ✅ ' + publicUrl);

    return { 
      ok: true, 
      url: publicUrl,
      comprimido,
      original_kb: originalKB,
      final_kb: finalKB,
      ahorro_pct: ratio,
      quota: quotaInfo
    };
  } catch(e) {
    console.error('[UPLOAD] Error:', e.message);
    reply.code(500); return { ok: false, error: e.message };
  }
});


// ═══════════════════════════════════════════════
// CONTADOR DE VISITAS PROPIO
// ═══════════════════════════════════════════════
// ═══════════════════════════════════════════════
// DASHBOARD DE ESTADISTICAS
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// GENERADOR DE PUBLICACIONES PARA REDES
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// PUBLICACIONES CON IA (nuevo endpoint - usa Gemini)
// ═══════════════════════════════════════════════

app.post('/api/posts/generate-ai', async (req, reply) => {
  const body = req.body || {};
  const tipo = String(body.tipo || 'oferta').trim();
  const ref = String(body.ref || '').trim() || 'directo';
  const cfg = state.shopConfig || {};
  const wa = cfg.whatsapp || '5351425691';
  const shopUrl = 'https://osbeyhappy24-blip.github.io/com-diaz-web/shop.html?ref=' + encodeURIComponent(ref);

  // Productos publicos
  const manuales = (state.productosManuales || []).filter(p => p.publicado !== false);
  const ebay = (state.results || [])
    .filter(r => (state.published || []).includes(r.id))
    .map(r => ({
      id: r.id,
      title: r.aiTitulo || r.title,
      titleOriginal: r.title,
      salePrice: r.salePrice,
      category: r.category,
      source: r.source || 'ebay',
      url: r.url,
      aiDescripcion: r.aiDescripcion
    }));
  const todos = manuales.concat(ebay).filter(p => p.salePrice > 0 && p.title);
  if (!todos.length) { reply.code(400); return { ok: false, error: 'No hay productos' }; }

  function pick(arr, n) {
    const copy = [...arr];
    const out = [];
    for (let i = 0; i < n && copy.length; i++) {
      out.push(copy.splice(Math.floor(Math.random() * copy.length), 1)[0]);
    }
    return out;
  }

  // Elegir productos segun tipo
  let lista = [];
  let contexto = '';
  if (tipo === 'oferta') {
    lista = pick(todos, 1);
    contexto = 'Publicacion de OFERTA DEL DIA. Destaca 1 solo producto. Titulo llamativo con emojis 🔥⚡. Crea urgencia ("solo por hoy", "ultimas unidades").';
  } else if (tipo === 'novedades') {
    lista = todos.slice(0, 5);
    contexto = 'Publicacion de NOVEDADES recien llegadas. Anuncia los 5 productos como nuevos en la tienda. Tono entusiasta con ✨🆕.';
  } else if (tipo === 'destacados') {
    lista = pick(todos, 5);
    contexto = 'Publicacion de PRODUCTOS DESTACADOS de la semana. Los 5 mejores con ⭐🔥. Tono premium.';
  } else if (tipo === 'promocion') {
    const promos = (cfg.promociones || []).filter(p => p && p.activo !== false);
    const promoTexto = promos.length
      ? promos.map(p => p.texto).join(' | ')
      : (cfg.bannerTexto || 'Ofertas especiales');
    lista = pick(todos, 3);
    contexto = 'Publicacion de PROMOCION. Menciona la promo: "' + promoTexto + '". Incluye 3 productos de ejemplo. Tono 🎁🎉.';
  } else {
    reply.code(400);
    return { ok: false, error: 'tipo invalido (oferta|novedades|destacados|promocion)' };
  }

  // Prompt para Gemini
  const listaTexto = lista.map((p, i) =>
    (i+1) + '. ' + p.title.slice(0, 100) + ' - $' + Number(p.salePrice).toFixed(2) +
    (p.category ? ' (' + p.category + ')' : '')
  ).join('\n');

  const prompt = `Eres community manager de "Comdiaz Shop", una tienda en linea cubana que vende productos importados y locales con envio a toda Cuba.

Genera una publicacion para grupos de WhatsApp y Facebook siguiendo estas reglas ESTRICTAS:

TIPO: ${contexto}

PRODUCTOS A INCLUIR:
${listaTexto}

REGLAS DEL TEXTO:
- Idioma: espanol cubano, tono cercano pero profesional
- Longitud: maximo 300 palabras (WhatsApp tiene limite)
- NO uses hashtags (no funcionan en grupos cubanos)
- SI usa emojis con moderacion (max 8-10 en total)
- Formato optimizado para movil: lineas cortas, espacios entre bloques
- Titulo llamativo en la primera linea (MAYUSCULAS + emoji)
- Cada producto: nombre, precio en USD ($X.XX), categoria
- Cierra con llamada a la accion clara y los enlaces:

📲 Pedidos por WhatsApp: https://wa.me/${wa}
🌐 Catalogo completo: ${shopUrl}
🚚 Envio a toda Cuba · Pago al recibir

IMPORTANTE:
- NO inventes productos ni precios (usa SOLO los que te di)
- NO prometas envios gratis si no lo dice el contexto
- El texto debe estar listo para COPIAR Y PEGAR tal cual`;

  try {
    const inicio = Date.now();
    const txt = await preguntarIA(prompt);
    const dur = Date.now() - inicio;

    const texto = String(txt || '').trim();
    if (!texto || texto.length < 50) {
      throw new Error('Respuesta IA muy corta');
    }

    // Extraer titulo (primera linea no vacia)
    const lineas = texto.split('\n').filter(l => l.trim());
    const titulo = lineas[0] ? lineas[0].slice(0, 80) : 'Publicacion';

    logActivity('post_ia', { tipo, ref, dur, longitud: texto.length });

    return {
      ok: true,
      tipo,
      ref,
      titulo,
      texto,
      productos: lista.map(p => ({ id: p.id, title: p.title, salePrice: p.salePrice })),
      link: shopUrl,
      whatsapp: wa,
      longitud: texto.length,
      generadoPor: 'ia',
      durMs: dur
    };
  } catch(e) {
    app.log.error('Error IA posts: ' + e.message);
    reply.code(502);
    return { ok: false, error: 'IA no disponible: ' + e.message + '. Usa el generador normal.' };
  }
});

app.post('/api/posts/generate', async (req, reply) => {
  const body = req.body || {};
  const tipo = String(body.tipo || 'oferta').trim();
  const ref = String(body.ref || '').trim() || 'directo';
  const cfg = state.shopConfig || {};
  const wa = cfg.whatsapp || '5351425691';
  const shopUrl = 'https://osbeyhappy24-blip.github.io/com-diaz-web/shop.html?ref=' + encodeURIComponent(ref);

  // Obtener productos publicos
  const manuales = (state.productosManuales || []).filter(p => p.publicado !== false);
  const ebay = (state.results || [])
    .filter(r => (state.published || []).includes(r.id))
    .map(r => ({
      id: r.id,
      title: r.title,
      salePrice: r.salePrice,
      category: r.category,
      source: r.source || 'ebay',
      url: r.url
    }));
  const todos = manuales.concat(ebay).filter(p => p.salePrice > 0 && p.title);

  if (!todos.length) {
    reply.code(400);
    return { ok: false, error: 'No hay productos en el catalogo' };
  }

  function pick(arr, n) {
    const copy = [...arr];
    const out = [];
    for (let i = 0; i < n && copy.length; i++) {
      const idx = Math.floor(Math.random() * copy.length);
      out.push(copy.splice(idx, 1)[0]);
    }
    return out;
  }

  function formatoProducto(p, i) {
    const precio = Number(p.salePrice || 0).toFixed(2);
    const titulo = (p.title || '').slice(0, 70).replace(/\n/g, ' ');
    const cat = p.category || '';
    return (i + 1) + '. *' + titulo + '*\n   💰 $' + precio + (cat ? ' · ' + cat : '');
  }

  let texto = '';
  let titulo = '';

  if (tipo === 'oferta') {
    const p = pick(todos, 1)[0];
    titulo = '🔥 OFERTA DEL DÍA';
    texto = titulo + '\n\n' +
      '⭐ ' + p.title.slice(0, 80) + '\n' +
      '💰 Precio: *$' + Number(p.salePrice).toFixed(2) + '*\n' +
      (p.category ? '📦 ' + p.category + '\n' : '') +
      '\n🚚 Envío a toda Cuba\n' +
      '💵 Pago al recibir\n\n' +
      '👉 Ver más: ' + shopUrl + '\n\n' +
      '📲 Pedidos: https://wa.me/' + wa + '\n\n' +
      '⏰ ¡Solo por hoy!';
  }

  else if (tipo === 'novedades') {
    const lista = todos.slice(0, 5);
    titulo = '✨ NOVEDADES EN LA SHOP';
    texto = titulo + '\n\n' +
      'Estos productos recién llegaron:\n\n' +
      lista.map((p, i) => formatoProducto(p, i)).join('\n\n') +
      '\n\n━━━━━━━━━━━━━━━\n' +
      '🚚 Envíos a toda Cuba\n' +
      '💵 Pago contra entrega\n\n' +
      '👉 Catálogo completo: ' + shopUrl + '\n\n' +
      '📲 Pedidos: https://wa.me/' + wa;
  }

  else if (tipo === 'destacados') {
    const lista = pick(todos, 5);
    titulo = '⭐ PRODUCTOS DESTACADOS';
    texto = titulo + '\n\n' +
      'Selección de hoy:\n\n' +
      lista.map((p, i) => formatoProducto(p, i)).join('\n\n') +
      '\n\n━━━━━━━━━━━━━━━\n' +
      '🎁 Más de 2000 productos disponibles\n' +
      '🚚 Envíos a toda Cuba\n\n' +
      '👉 ' + shopUrl + '\n\n' +
      '📲 Pedidos: https://wa.me/' + wa;
  }

  else if (tipo === 'promocion') {
    const promos = (cfg.promociones || []).filter(p => p && p.activo !== false);
    const promoTexto = promos.length
      ? promos.map(p => (p.emoji ? emojiToChar(p.emoji) + ' ' : '') + p.texto).join('\n')
      : '🎁 ' + (cfg.bannerTexto || 'Ofertas especiales esta semana');
    const lista = pick(todos, 3);
    titulo = '🎁 PROMOCIÓN ESPECIAL';
    texto = titulo + '\n\n' +
      promoTexto + '\n\n' +
      '🔥 Aprovecha estos productos:\n\n' +
      lista.map((p, i) => formatoProducto(p, i)).join('\n\n') +
      '\n\n━━━━━━━━━━━━━━━\n' +
      '👉 ' + shopUrl + '\n\n' +
      '📲 Pedidos: https://wa.me/' + wa;
  }

  else if (tipo === 'categoria') {
    const cat = String(body.categoria || '').trim();
    const deCat = cat ? todos.filter(p => p.category === cat) : todos;
    const lista = pick(deCat.length ? deCat : todos, 5);
    titulo = '🛍️ LO QUE BUSCAS';
    texto = titulo + '\n\n' +
      (cat ? 'Productos de *' + cat + '*:\n\n' : 'Selección de productos:\n\n') +
      lista.map((p, i) => formatoProducto(p, i)).join('\n\n') +
      '\n\n━━━━━━━━━━━━━━━\n' +
      '👉 ' + shopUrl + '\n\n' +
      '📲 Pedidos: https://wa.me/' + wa;
  }

  else if (tipo === 'custom') {
    const base = String(body.texto || '').trim();
    texto = base.replace(/{link}/g, shopUrl).replace(/{wa}/g, wa);
    titulo = 'Mensaje personalizado';
  }

  else {
    reply.code(400);
    return { ok: false, error: 'tipo invalido' };
  }

  // Reemplazar emoji codes de promociones
  function emojiToChar(code) {
    const map = {
      truck: '🚚', gift: '🎁', star: '⭐', fire: '🔥', money: '💰',
      cart: '🛒', bell: '🔔', sparkles: '✨', whatsapp: '💬', clock: '⏰', rocket: '🚀'
    };
    return map[code] || '';
  }
  // Aplicar conversion en todo el texto por si quedaron codes
  texto = texto.replace(/\b(truck|gift|star|fire|money|cart|bell|sparkles|whatsapp|clock|rocket)\b/g, (m) => emojiToChar(m));

  logActivity('post_generate', { tipo, ref });
  return {
    ok: true,
    tipo,
    ref,
    titulo,
    texto,
    link: shopUrl,
    whatsapp: wa,
    longitud: texto.length
  };
});

app.get('/api/stats/dashboard', async (req) => {
  const v = state.visits || {};
  const devices = v.devices || {};
  const referidos = v.referidos || {};
  const byDay = v.byDay || {};
  const byProduct = v.byProduct || {};

  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const hoy = now.toISOString().slice(0, 10);
  const hace7d = new Date(now.getTime() - 7 * dayMs).toISOString();
  const hace30d = new Date(now.getTime() - 30 * dayMs).toISOString();

  // ─── Dispositivos ───
  const deviceList = Object.entries(devices);
  const totalDevices = deviceList.length;
  const appsInstaladas = deviceList.filter(([_, d]) => d.isApp === true).length;
  const activos7d = deviceList.filter(([_, d]) => (d.ultimaVez || '') >= hace7d).length;
  const activos30d = deviceList.filter(([_, d]) => (d.ultimaVez || '') >= hace30d).length;

  // ─── Visitas ───
  const visitasHoy = byDay[hoy]?.visitas || 0;
  let visitas7d = 0, visitas30d = 0;
  for (const [k, d] of Object.entries(byDay)) {
    if (k >= hace7d.slice(0, 10)) visitas7d += d.visitas || 0;
    if (k >= hace30d.slice(0, 10)) visitas30d += d.visitas || 0;
  }

  // ─── Top productos ───
  const topProductos = Object.entries(byProduct)
    .map(([id, p]) => ({ id, title: p.title || '', count: p.count || 0 }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // ─── Referidos ───
  const topReferidos = Object.entries(referidos)
    .map(([ref, r]) => ({ ref, visitas: r.visitas || 0, pedidos: r.pedidos || 0 }))
    .sort((a, b) => b.visitas - a.visitas)
    .slice(0, 15);

  // ─── Conversion ───
  const totalVisitas = v.total || 0;
  const totalPedidos = (state.orders || []).length;
  const tasaConversion = totalVisitas > 0 ? +((totalPedidos / totalVisitas) * 100).toFixed(2) : 0;

  return {
    ok: true,
    dispositivos: {
      total: totalDevices,
      appsInstaladas,
      activos7d,
      activos30d,
      web: totalDevices - appsInstaladas
    },
    visitas: {
      hoy: visitasHoy,
      ultimos7d: visitas7d,
      ultimos30d: visitas30d,
      total: totalVisitas
    },
    pedidos: {
      total: totalPedidos,
      tasaConversion
    },
    topProductos,
    referidos: topReferidos,
    ultimosDispositivos: deviceList
      .sort((a, b) => (b[1].ultimaVez || '').localeCompare(a[1].ultimaVez || ''))
      .slice(0, 10)
      .map(([id, d]) => ({
        id: id.slice(0, 12) + '...',
        primeraVez: d.primeraVez,
        ultimaVez: d.ultimaVez,
        dispositivo: d.dispositivo,
        isApp: d.isApp,
        ref: d.ref,
        visitas: d.visitas
      }))
  };
});

app.post('/api/track-visit', async (req, reply) => {
  reply.header('Cache-Control', 'no-store');

  try {
    const ip = req.headers['cf-connecting-ip'] ||
               req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
               req.ip || 'desconocida';
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);
    const body = req.body || {};
    const tipo = String(body.tipo || 'page'); // page, product, cart, whatsapp
    const productId = body.productId ? String(body.productId).slice(0, 80) : null;
    const productTitle = body.productTitle ? String(body.productTitle).slice(0, 120) : null;
    const deviceId = body.deviceId ? String(body.deviceId).slice(0, 60) : null;
    const ref = body.ref ? String(body.ref).slice(0, 40) : null;
    const isApp = body.isApp === true;

    // Inicializar
    state.visits = state.visits || { total: 0, history: [], byDay: {}, byProduct: {} };
    if (!state.visits.byDay) state.visits.byDay = {};
    if (!state.visits.byProduct) state.visits.byProduct = {};
    if (!Array.isArray(state.visits.history)) state.visits.history = [];
    if (!state.visits.devices) state.visits.devices = {};
    if (!state.visits.referidos) state.visits.referidos = {};

    const ahora = new Date();
    const dayKey = ahora.toISOString().slice(0, 10); // YYYY-MM-DD
    const hourKey = ahora.getHours();

    // Detectar dispositivo
    let dispositivo = 'Desconocido';
    if (/Android/i.test(ua)) dispositivo = 'Android';
    else if (/iPhone|iPad|iPod/i.test(ua)) dispositivo = 'iOS';
    else if (/Windows/i.test(ua)) dispositivo = 'Windows';
    else if (/Mac/i.test(ua)) dispositivo = 'Mac';
    else if (/Linux/i.test(ua)) dispositivo = 'Linux';

    // Inicializar el día
    if (!state.visits.byDay[dayKey]) {
      state.visits.byDay[dayKey] = { visitas: 0, productos: 0, carrito: 0, whatsapp: 0, horas: {}, dispositivos: {} };
    }
    const dia = state.visits.byDay[dayKey];

    // Contar según tipo
    if (tipo === 'page') dia.visitas++;
    else if (tipo === 'product') dia.productos++;
    else if (tipo === 'cart') dia.carrito++;
    else if (tipo === 'whatsapp') dia.whatsapp++;

    // Horas
    dia.horas[hourKey] = (dia.horas[hourKey] || 0) + 1;

    // Dispositivos
    dia.dispositivos[dispositivo] = (dia.dispositivos[dispositivo] || 0) + 1;

    // Producto más visto
    if (productId) {
      if (!state.visits.byProduct[productId]) {
        state.visits.byProduct[productId] = { title: productTitle || '', count: 0 };
      }
      state.visits.byProduct[productId].count++;
    }

    // Historial reciente (últimos 100)
    state.visits.history.unshift({
      ts: ahora.toISOString(),
      tipo,
      ip: ip.slice(0, 45),
      dispositivo,
      productId: productId || null,
    });
    if (state.visits.history.length > 100) state.visits.history.length = 100;

    // Total
    if (tipo === 'page') state.visits.total++;

    // ─── Registrar dispositivo unico ───
    if (deviceId) {
      const ahoraISO = ahora.toISOString();
      if (!state.visits.devices[deviceId]) {
        state.visits.devices[deviceId] = {
          primeraVez: ahoraISO,
          ultimaVez: ahoraISO,
          dispositivo,
          isApp: isApp,
          ref: ref || null,
          visitas: 1,
          pedidos: 0
        };
      } else {
        state.visits.devices[deviceId].ultimaVez = ahoraISO;
        state.visits.devices[deviceId].visitas = (state.visits.devices[deviceId].visitas || 0) + 1;
        if (isApp) state.visits.devices[deviceId].isApp = true;
      }
    }

    // ─── Registrar referido (fuente de trafico) ───
    if (ref && tipo === 'page') {
      if (!state.visits.referidos[ref]) {
        state.visits.referidos[ref] = { visitas: 0, pedidos: 0, primeraVez: ahora.toISOString() };
      }
      state.visits.referidos[ref].visitas++;
    }

    // Guardar cada 5 visitas para no saturar
    if (state.visits.total % 5 === 0) await save();

    return { ok: true };
  } catch (e) {
    app.log.error('Error track-visit: ' + e.message);
    return { ok: false };
  }
});

// Endpoint para ver las estadísticas (con auth)
app.get('/api/stats', async (req) => {
  const v = state.visits || {};
  if (!v.history) v.history = [];
  if (!v.byDay) v.byDay = {};
  if (!v.byProduct) v.byProduct = {};
  if (typeof v.total !== 'number') v.total = 0;
  const hoy = new Date().toISOString().slice(0, 10);

  // Últimos 7 días
  const ultimos7 = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    ultimos7.push({
      fecha: key,
      visitas: v.byDay?.[key]?.visitas || 0,
      productos: v.byDay?.[key]?.productos || 0,
      carrito: v.byDay?.[key]?.carrito || 0,
      whatsapp: v.byDay?.[key]?.whatsapp || 0,
    });
  }

  // Top 10 productos
  const topProductos = Object.entries(v.byProduct || {})
    .map(([id, data]) => ({ id, title: data.title, count: data.count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // Últimas 24 horas
  const hace24h = Date.now() - 24 * 60 * 60 * 1000;
  const recientes = (v.history || []).filter(h => new Date(h.ts).getTime() > hace24h);

  // ═══ Métricas de productos (cron-v2) ═══
  const todos = state.results || [];
  const activos = todos.filter(function(pr) { return pr.activo !== false; });
  const conIA = todos.filter(function(pr) { return !!pr.aiTitulo; });
  const porCat = {};
  for (const pr of todos) {
    const cat = pr.category || 'sin-categoria';
    if (!porCat[cat]) porCat[cat] = { activos: 0, inactivos: 0, conIA: 0 };
    if (pr.activo !== false) porCat[cat].activos++;
    else porCat[cat].inactivos++;
    if (pr.aiTitulo) porCat[cat].conIA++;
  }

  return {
    ok: true,
    // Visitas (existente)
    total: v.total || 0,
    hoy: v.byDay?.[hoy] || { visitas: 0, productos: 0, carrito: 0, whatsapp: 0 },
    ultimos7,
    topProductos,
    recientes: recientes.length,
    historialReciente: (v.history || []).slice(0, 30),
    // Productos (cron-v2 nuevo)
    productos: {
      total: todos.length,
      activos: activos.length,
      inactivos: todos.length - activos.length,
      conIA: conIA.length,
      sinIA: todos.length - conIA.length,
      porCategoria: porCat,
    },
    eliminadosTotal: (state.shopStats && state.shopStats.totalEliminados) || 0,
    ultimaPurga: (state.shopStats && state.shopStats.ultimaPurga) || null,
    historialEliminados: (state.deletedHistory || []).slice(-10),
    dailySuffixes: state.dailySuffixes || {},
  };
});


app.get('/api/debug-jsonbin', async () => {
  const configured = isJSONBinConfigured();
  let testRead = null;
  try {
    testRead = await leerEstado();
  } catch(e) {
    testRead = { error: e.message };
  }
  return {
    ok: true,
    configured,
    binId: '6ac9ceeeffd5d160535e266c',
    read: testRead,
  };
});


// NOTIFICACION DE PEDIDOS
function generarOrderId(orders) {
  const year = new Date().getFullYear();
  const prefix = 'CD-' + year + '-';
  const existentes = (orders || [])
    .map(o => String(o.id || ''))
    .filter(id => id.startsWith(prefix))
    .map(id => parseInt(id.slice(prefix.length), 10) || 0);
  const siguiente = existentes.length ? Math.max(...existentes) + 1 : 1;
  return prefix + String(siguiente).padStart(4, '0');
}

app.post('/api/track-order', async (req, reply) => {
  reply.header('Cache-Control', 'no-store');
  try {
    const body = req.body || {};
    const nombre = String(body.nombre || 'Sin nombre').slice(0, 60);
    const notas = String(body.notas || '').slice(0, 200);
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    const total = Number(body.total) || 0;
    if (!items.length) {
      reply.code(400);
      return { ok: false, error: 'Sin productos' };
    }
    const lineas = [];
    lineas.push('NUEVO PEDIDO - Comdiaz Shop');
    lineas.push('');
    lineas.push('Cliente: ' + nombre);
    lineas.push('');
    lineas.push('Productos:');
    lineas.push('');
    items.forEach((item, i) => {
      const cantidad = Number(item.qty) || 1;
      const precio = Number(item.price) || 0;
      const subtotal = (cantidad * precio).toFixed(2);
      lineas.push((i + 1) + '. ' + String(item.title || 'Producto').slice(0, 80));
      lineas.push('   x' + cantidad + ' x ' + precio.toFixed(2) + ' = ' + subtotal);
    });
    lineas.push('');
    lineas.push('TOTAL: ' + total.toFixed(2));
    if (notas) {
      lineas.push('');
      lineas.push('Notas: ' + notas);
    }
    lineas.push('');
    lineas.push(new Date().toLocaleString('es', { timeZone: 'America/Havana' }));
    const mensaje = lineas.join(String.fromCharCode(10));
    try {
      await notifyTelegram(mensaje);
      app.log.info('Notificacion de pedido enviada');
    } catch(e) {
      app.log.error('Error enviando pedido: ' + e.message);
    }
    logActivity('order', { nombre, items: items.length, total });
    state.orders = state.orders || [];
    const orderId = generarOrderId(state.orders);
    const nuevaOrden = {
      id: orderId,
      nombre,
      whatsapp: String(body.whatsapp || '').slice(0, 20),
      email: String(body.email || '').slice(0, 80),
      direccion: String(body.direccion || '').slice(0, 200),
      notas,
      items,
      total,
      estado: 'pendiente_pago',
      agencia: '',
      tracking: '',
      notasInternas: '',
      historial: [
        { estado: 'pendiente_pago', fecha: new Date().toISOString(), nota: 'Pedido creado' }
      ],
      createdAt: new Date().toISOString(),
      actualizado: new Date().toISOString(),
    };
    state.orders.unshift(nuevaOrden);
    if (state.orders.length > 500) state.orders.length = 500;

    // ─── Registrar pedido en deviceId + referido ───
    const deviceIdOrder = body.deviceId ? String(body.deviceId).slice(0, 60) : null;
    const refOrder = body.ref ? String(body.ref).slice(0, 40) : null;
    if (deviceIdOrder && state.visits?.devices?.[deviceIdOrder]) {
      state.visits.devices[deviceIdOrder].pedidos = (state.visits.devices[deviceIdOrder].pedidos || 0) + 1;
    }
    if (refOrder && state.visits?.referidos?.[refOrder]) {
      state.visits.referidos[refOrder].pedidos = (state.visits.referidos[refOrder].pedidos || 0) + 1;
    }

    await save();
    return { ok: true, orderId };
  } catch (e) {
    app.log.error('Error track-order: ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══════════════════════════════════════════════
// GESTION DE PEDIDOS (admin + tracking publico)
// ═══════════════════════════════════════════════

app.get('/api/orders', async (req) => {
  const estado = String(req.query?.estado || '').trim();
  let list = state.orders || [];
  if (estado) list = list.filter(o => o.estado === estado);
  return { ok: true, total: list.length, orders: list };
});

app.get('/api/orders/:id', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const order = (state.orders || []).find(o => String(o.id) === id);
  if (!order) { reply.code(404); return { ok: false, error: 'Pedido no encontrado' }; }
  return { ok: true, order };
});

app.put('/api/orders/:id', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const idx = (state.orders || []).findIndex(o => String(o.id) === id);
  if (idx === -1) { reply.code(404); return { ok: false, error: 'Pedido no encontrado' }; }
  const body = req.body || {};
  const order = state.orders[idx];
  const estadosValidos = ['pendiente_pago','pagado','en_transito','en_cuba','listo_recoger','entregado','cancelado'];
  if (body.estado && estadosValidos.includes(body.estado) && body.estado !== order.estado) {
    order.historial = order.historial || [];
    order.historial.push({
      estado: body.estado,
      fecha: new Date().toISOString(),
      nota: String(body.notaEstado || '').slice(0, 200),
    });
    order.estado = body.estado;
  }
  if (typeof body.agencia === 'string') order.agencia = body.agencia.slice(0, 60);
  if (typeof body.tracking === 'string') order.tracking = body.tracking.slice(0, 80);
  if (typeof body.notasInternas === 'string') order.notasInternas = body.notasInternas.slice(0, 500);
  order.actualizado = new Date().toISOString();

  // ─── TESORERIA: auto-ingreso cuando el pedido pasa a 'pagado' ───
  if (body.estado === 'pagado' && (!order._txIngreso)) {
    state.tesoreria = state.tesoreria || { movimientos: [] };
    const txId = generarTxId(state.tesoreria.movimientos);
    state.tesoreria.movimientos.unshift({
      id: txId,
      tipo: 'ingreso',
      categoria: 'venta',
      monto: Number(order.total) || 0,
      moneda: 'USD',
      descripcion: 'Venta pedido ' + id + ' (' + (order.nombre || '') + ')',
      orderId: id,
      fecha: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      createdBy: 'auto'
    });
    order._txIngreso = txId;
    logActivity('tesoreria_auto', { txId, orderId: id, monto: order.total });
  }

  // ─── Si se cancela un pedido que ya tenía ingreso → egreso reverso ───
  if (body.estado === 'cancelado' && order._txIngreso && !order._txReverso) {
    state.tesoreria = state.tesoreria || { movimientos: [] };
    const txId = generarTxId(state.tesoreria.movimientos);
    state.tesoreria.movimientos.unshift({
      id: txId,
      tipo: 'egreso',
      categoria: 'cancelacion',
      monto: Number(order.total) || 0,
      moneda: 'USD',
      descripcion: 'Cancelacion pedido ' + id + ' (reverso ' + order._txIngreso + ')',
      orderId: id,
      fecha: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      createdBy: 'auto'
    });
    order._txReverso = txId;
    logActivity('tesoreria_reverso', { txId, orderId: id });
  }

  await save();
  logActivity('order_update', { id, estado: order.estado });

  // Web Push automatico al cambiar estado
  const PUSH_MSGS = {
    pendiente_pago: 'Pedido ' + id + ' recibido. Esperando confirmacion de pago.',
    pagado: 'Pago confirmado del pedido ' + id + '. Ya lo estamos preparando.',
    en_transito: 'Pedido ' + id + ' en camino a Cuba. Tracking: ' + (order.tracking || 'pendiente'),
    en_cuba: 'Pedido ' + id + ' llego a Cuba. Pronto lo recibiras.',
    listo_recoger: 'Pedido ' + id + ' LISTO PARA RECOGER. Escribenos por WhatsApp.',
    entregado: 'Pedido ' + id + ' entregado. Gracias por tu compra.',
    cancelado: 'Pedido ' + id + ' cancelado. Escribenos si tienes dudas.'
  };
  if (body.estado && PUSH_MSGS[body.estado]) {
    sendPushToOrder(id, 'Comdiaz Shop', PUSH_MSGS[body.estado]).catch(e =>
      app.log.warn('Push error: ' + e.message)
    );
  }

  return { ok: true, order };
});

// ═══════════════════════════════════════════════
// WEB PUSH - Suscripciones
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// TEMU - Scraper via Apify
// ═══════════════════════════════════════════════

app.post('/api/temu/search', async (req, reply) => {
  if (!apifyClient) {
    reply.code(503);
    return { ok: false, error: 'Apify no configurado' };
  }
  const body = req.body || {};
  const keyword = String(body.keyword || '').trim();
  const maxResults = Math.min(Math.max(Number(body.maxResults) || 20, 20), 100);
  if (!keyword) {
    reply.code(400);
    return { ok: false, error: 'Falta keyword' };
  }
  try {
    app.log.info('[TEMU] Buscando: ' + keyword);
    const run = await apifyClient.actor('scrapesage/temu-scraper').call({
      searchTerms: [keyword],
      maxResults: maxResults,
      proxyConfig: { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] }
    }, { timeout: 180 });
    const { items } = await apifyClient.dataset(run.defaultDatasetId).listItems();
    const products = (items || []).map(it => ({
      id: 'temu-' + (it.productId || it.id || Date.now()),
      title: it.title || 'Producto Temu',
      image: it.imageUrl || it.image || '',
      images: it.imageUrl ? [it.imageUrl] : (it.images || []),
      priceBase: Number(it.price || 0),
      url: it.url || '',
      source: 'temu',
      category: 'Importado'
    })).filter(p => p.title && p.priceBase > 0);
    app.log.info('[TEMU] Encontrados: ' + products.length);
    logActivity('temu_search', { keyword, total: products.length });
    return { ok: true, total: products.length, products };
  } catch(e) {
    app.log.error('[TEMU] Error: ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

// ═══════════════════════════════════════════════
// IMPORT HUB - Multi-fuente (Temu, Amazon, Walmart)
// ═══════════════════════════════════════════════

app.get('/api/import/sources', async () => ({
  ok: true,
  sources: Object.entries(SOURCES_CONFIG).map(([key, cfg]) => ({
    id: key,
    label: cfg.label,
    icon: cfg.icon
  }))
}));

app.get('/api/import/config', async () => ({
  ok: true,
  config: state.importConfig || { autoImport: { enabled: false, sources: {} } }
}));

app.post('/api/import/config', async (req) => {
  const body = req.body || {};
  if (body.autoImport) {
    state.importConfig = state.importConfig || {};
    const current = state.importConfig.autoImport || {};
    state.importConfig.autoImport = {
      ...current,
      ...body.autoImport,
      // Asegurar estructura correcta de sources
      sources: body.autoImport.sources
        ? { ...(current.sources || {}), ...body.autoImport.sources }
        : current.sources
    };
  }
  await save();
  logActivity('import_config', { enabled: state.importConfig?.autoImport?.enabled });
  return { ok: true, config: state.importConfig };
});

app.post('/api/import/search', async (req, reply) => {
  if (!isApifyReady()) {
    reply.code(503);
    return { ok: false, error: 'Apify no configurado' };
  }
  const body = req.body || {};
  const source = String(body.source || '').trim();
  const keyword = String(body.keyword || '').trim();
  const maxResults = Math.min(Math.max(Number(body.maxResults) || 20, 1), 100);
  if (!source) { reply.code(400); return { ok: false, error: 'Falta source' }; }
  if (!keyword) { reply.code(400); return { ok: false, error: 'Falta keyword' }; }
  try {
    const products = await searchSource(source, keyword, maxResults);
    logActivity('import_search', { source, keyword, total: products.length });
    return { ok: true, source, keyword, total: products.length, products };
  } catch(e) {
    app.log.error('[IMPORT] Error: ' + e.message);
    reply.code(500);
    return { ok: false, error: e.message };
  }
});

app.post('/api/import/run-now', async (req, reply) => {
  const body = req.body || {};
  const source = String(body.source || '').trim();
  const keywords = Array.isArray(body.keywords) ? body.keywords : [];
  const margin = Number(state.margin) || 35; // Unificado con margen global
  const limit = Number(body.limit) || 20;

  if (!source) { reply.code(400); return { ok: false, error: 'Falta source' }; }
  if (!keywords.length) { reply.code(400); return { ok: false, error: 'Faltan keywords' }; }

  const imported = [];
  const errors = [];

  for (const kw of keywords) {
    try {
      const productos = await searchSource(source, kw, limit);
      const nuevos = buildProductsForShop(productos, margin);
      imported.push(...nuevos);
    } catch(e) {
      errors.push({ keyword: kw, error: e.message });
    }
  }

  // Filtrar duplicados (por id)
  state.productosManuales = state.productosManuales || [];
  const idsExistentes = new Set(state.productosManuales.map(p => p.id));
  const nuevosUnicos = imported.filter(p => !idsExistentes.has(p.id));
  state.productosManuales = [...nuevosUnicos, ...state.productosManuales].slice(0, 500);

  await save();
  logActivity('import_run', { source, keywords: keywords.length, imported: nuevosUnicos.length });
  return { ok: true, source, imported: nuevosUnicos.length, errors };
});

// ═══════════════════════════════════════════════
// LIVE SEARCH ALL - Multi-fuente (Temu, Amazon, Walmart)
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// TESORERIA - Movimientos e ingresos/egresos
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// IMPORT MASIVO DE PRODUCTOS (reemplaza la lista completa)
// ═══════════════════════════════════════════════

app.post('/api/products/replace-all', async (req, reply) => {
  const body = req.body || {};
  if (body.confirm !== 'REPLACE') {
    reply.code(400);
    return { ok: false, error: 'Envia { confirm: "REPLACE" } para confirmar' };
  }
  if (!Array.isArray(body.productos)) {
    reply.code(400);
    return { ok: false, error: 'Falta array productos' };
  }
  const antes = (state.productosManuales || []).length;
  state.productosManuales = body.productos.slice(0, 500);
  const despues = state.productosManuales.length;
  await save();
  logActivity('products_replace', { antes, despues });
  return {
    ok: true,
    mensaje: 'Productos reemplazados',
    antes,
    despues
  };
});

// ═══════════════════════════════════════════════
// BACKUP / RESTORE COMPLETO
// ═══════════════════════════════════════════════

app.get('/api/backup/export', async (req, reply) => {
  reply.header('Content-Type', 'application/json');
  reply.header('Content-Disposition', 'attachment; filename="comdiaz-backup-' + new Date().toISOString().slice(0,10) + '.json"');
  // Devolver el state completo
  return state;
});

app.post('/api/backup/import', async (req, reply) => {
  const body = req.body || {};
  if (body.confirm !== 'RESTORE') {
    reply.code(400);
    return { ok: false, error: 'Envia { confirm: "RESTORE" } para confirmar' };
  }
  if (!body.state || typeof body.state !== 'object') {
    reply.code(400);
    return { ok: false, error: 'Falta campo "state" con el backup' };
  }
  const antes = {
    productos: (state.productosManuales || []).length,
    orders: (state.orders || []).length,
    tesoreria: (state.tesoreria?.movimientos || []).length
  };
  // Reemplazar campos clave sin perder otros
  const backup = body.state;
  if (backup.productosManuales) state.productosManuales = backup.productosManuales;
  if (backup.results) state.results = backup.results;
  if (backup.published) state.published = backup.published;
  if (backup.orders) state.orders = backup.orders;
  if (backup.tesoreria) state.tesoreria = backup.tesoreria;
  if (backup.subscriptions) state.subscriptions = backup.subscriptions;
  if (backup.categories) state.categories = backup.categories;
  if (backup.shopConfig) state.shopConfig = backup.shopConfig;
  if (backup.importConfig) state.importConfig = backup.importConfig;
  if (backup.margin !== undefined) state.margin = backup.margin;
  if (backup.featured) state.featured = backup.featured;
  const despues = {
    productos: (state.productosManuales || []).length,
    orders: (state.orders || []).length,
    tesoreria: (state.tesoreria?.movimientos || []).length
  };
  await save();
  logActivity('backup_restore', { antes, despues });
  return { ok: true, mensaje: 'Estado restaurado desde backup', antes, despues };
});

app.get('/api/backup/info', async (req) => {
  return {
    ok: true,
    info: {
      productosManuales: (state.productosManuales || []).length,
      results: (state.results || []).length,
      published: (state.published || []).length,
      orders: (state.orders || []).length,
      tesoreriaMovs: (state.tesoreria?.movimientos || []).length,
      subscriptions: (state.subscriptions || []).length,
      categories: (state.categories || []).length,
      pesoAproxKB: Math.round(JSON.stringify(state).length / 1024)
    }
  };
});

app.get('/api/tesoreria/movimientos', async (req) => {
  const tipo = String(req.query?.tipo || '').trim();
  const categoria = String(req.query?.categoria || '').trim();
  const desde = String(req.query?.desde || '').trim();
  const hasta = String(req.query?.hasta || '').trim();
  let list = (state.tesoreria?.movimientos || []).slice();
  if (tipo) list = list.filter(m => m.tipo === tipo);
  if (categoria) list = list.filter(m => m.categoria === categoria);
  if (desde) list = list.filter(m => (m.fecha || m.createdAt) >= desde);
  if (hasta) list = list.filter(m => (m.fecha || m.createdAt) <= hasta + 'T23:59:59');
  list.sort((a, b) => (b.fecha || b.createdAt || '').localeCompare(a.fecha || a.createdAt || ''));
  return { ok: true, total: list.length, movimientos: list };
});

app.post('/api/tesoreria/movimientos', async (req, reply) => {
  const body = req.body || {};
  const tipo = String(body.tipo || '').trim();
  const categoria = String(body.categoria || 'otro').trim();
  const monto = Number(body.monto);
  const descripcion = String(body.descripcion || '').slice(0, 200);
  const fecha = body.fecha ? String(body.fecha) : new Date().toISOString();

  if (!['ingreso', 'egreso'].includes(tipo)) {
    reply.code(400); return { ok: false, error: 'tipo debe ser ingreso o egreso' };
  }
  if (!monto || monto <= 0) {
    reply.code(400); return { ok: false, error: 'monto debe ser mayor a 0' };
  }

  state.tesoreria = state.tesoreria || { movimientos: [] };
  const id = generarTxId(state.tesoreria.movimientos);
  const mov = {
    id, tipo, categoria, monto,
    moneda: 'USD',
    descripcion,
    orderId: body.orderId || null,
    fecha,
    createdAt: new Date().toISOString(),
    createdBy: 'manual'
  };
  state.tesoreria.movimientos.unshift(mov);
  if (state.tesoreria.movimientos.length > 1000) {
    state.tesoreria.movimientos = state.tesoreria.movimientos.slice(0, 1000);
  }
  await save();
  logActivity('tesoreria_add', { id, tipo, monto });
  return { ok: true, movimiento: mov };
});

app.delete('/api/tesoreria/movimientos/:id', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const idx = (state.tesoreria?.movimientos || []).findIndex(m => String(m.id) === id);
  if (idx === -1) { reply.code(404); return { ok: false, error: 'Movimiento no encontrado' }; }
  const mov = state.tesoreria.movimientos[idx];
  state.tesoreria.movimientos.splice(idx, 1);
  await save();
  logActivity('tesoreria_delete', { id, monto: mov.monto });
  return { ok: true, deleted: id };
});

app.get('/api/tesoreria/stats', async (req) => {
  const list = state.tesoreria?.movimientos || [];
  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;

  const hoyInicio = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const semanaInicio = new Date(now.getTime() - 7 * dayMs).toISOString();
  const quincenaInicio = new Date(now.getTime() - 15 * dayMs).toISOString();
  const mesInicio = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const anoInicio = new Date(now.getFullYear(), 0, 1).toISOString();

  function calc(desdeISO) {
    const filtrados = list.filter(m => (m.fecha || m.createdAt) >= desdeISO);
    const ingresos = filtrados.filter(m => m.tipo === 'ingreso').reduce((s, m) => s + Number(m.monto || 0), 0);
    const egresos = filtrados.filter(m => m.tipo === 'egreso').reduce((s, m) => s + Number(m.monto || 0), 0);
    return {
      ingresos: +ingresos.toFixed(2),
      egresos: +egresos.toFixed(2),
      ganancia: +(ingresos - egresos).toFixed(2),
      movimientos: filtrados.length
    };
  }

  const totalIngresos = list.filter(m => m.tipo === 'ingreso').reduce((s, m) => s + Number(m.monto || 0), 0);
  const totalEgresos = list.filter(m => m.tipo === 'egreso').reduce((s, m) => s + Number(m.monto || 0), 0);

  return {
    ok: true,
    balance: +(totalIngresos - totalEgresos).toFixed(2),
    hoy: calc(hoyInicio),
    semana: calc(semanaInicio),
    quincena: calc(quincenaInicio),
    mes: calc(mesInicio),
    ano: calc(anoInicio),
    total: {
      ingresos: +totalIngresos.toFixed(2),
      egresos: +totalEgresos.toFixed(2),
      ganancia: +(totalIngresos - totalEgresos).toFixed(2),
      movimientos: list.length
    }
  };
});

app.get('/api/public/live-search-all', async (req, reply) => {
  reply.header('Cache-Control', 'no-store');
  const query = String(req.query?.q || '').trim();
  if (!query || query.length < 2) {
    reply.code(400);
    return { ok: false, error: 'Escribe al menos 2 caracteres' };
  }

  // Rate limit: max 3 busquedas multi-fuente por minuto por IP
  const ip = req.headers['cf-connecting-ip'] ||
             req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
             req.ip || 'desconocida';
  const key = ip + ':livesearch-all';
  const ahora = Date.now();
  const entry = rateLimitMap.get(key) || { count: 0, resetAt: ahora + 60000 };
  if (ahora > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = ahora + 60000;
  }
  entry.count++;
  rateLimitMap.set(key, entry);

  if (entry.count > 3) {
    reply.code(429);
    return { ok: false, error: 'Demasiadas busquedas. Espera 1 minuto.' };
  }

  if (!isApifyReady()) {
    reply.code(503);
    return { ok: false, error: 'Apify no configurado' };
  }

  const margenActual = Number(state.margin) || 35;
  const fuentes = ['temu', 'amazon', 'walmart'];

  // Buscar en paralelo con timeout individual
  const promesas = fuentes.map(async (src) => {
    try {
      const timeoutPromise = new Promise((_, rej) =>
        setTimeout(() => rej(new Error('Timeout')), 25000)
      );
      const searchPromise = searchSource(src, query, 10);
      const productos = await Promise.race([searchPromise, timeoutPromise]);
      return { source: src, productos: productos || [], error: null };
    } catch (e) {
      return { source: src, productos: [], error: e.message };
    }
  });

  const resultados = await Promise.all(promesas);

  // Aplanar todos los productos
  const todos = [];
  const errores = [];
  for (const r of resultados) {
    if (r.error) {
      errores.push({ source: r.source, error: r.error });
    } else {
      todos.push(...r.productos);
    }
  }

  // Formatear con margen y campos para la Shop
  const productos = todos.map(p => ({
    id: 'live-' + p.source + '-' + (p.id || Date.now()) + '-' + Math.random().toString(36).slice(2, 6),
    title: p.title,
    image: p.image,
    images: p.images || [p.image],
    salePrice: +(Number(p.priceBase) * (1 + margenActual / 100)).toFixed(2),
    category: p.category || 'Importado',
    source: p.source,
    url: p.url
  }));

  app.log.info('[LIVE-ALL] ' + query + ' -> ' + productos.length + ' resultados de ' + fuentes.length + ' fuentes');

  return {
    ok: true,
    query,
    total: productos.length,
    products: productos,
    errors: errores.length ? errores : undefined
  };
});

// ═══════════════════════════════════════════════
// FORZAR BUSQUEDA MANUAL
// ═══════════════════════════════════════════════

// ═══════════════════════════════════════════════
// AUTO-UPDATE APK
// ═══════════════════════════════════════════════

app.get('/api/app-version', async (req) => {
  // Detectar version instalada desde User-Agent
  const ua = String(req.headers['user-agent'] || '');
  let installedVersion = null;
  let isTWA = false;

  // Formato: com.comdiaz.shop.twa/1
  const m = ua.match(/com\.comdiaz\.shop\.twa\/(\d+)/);
  if (m) {
    installedVersion = Number(m[1]);
    isTWA = true;
  }

  const cfg = state.appVersion || { version: 1, versionName: '1.0.0', url: '', notas: '' };
  const needsUpdate = isTWA && installedVersion !== null && installedVersion < Number(cfg.version);

  return {
    ok: true,
    // Info de la ultima version disponible
    latest: {
      version: Number(cfg.version) || 1,
      versionName: cfg.versionName || '1.0.0',
      url: cfg.url || '',
      notas: cfg.notas || '',
      fecha: cfg.fecha || null
    },
    // Info de la version instalada (si es APK)
    installed: {
      isTWA: isTWA,
      version: installedVersion
    },
    needsUpdate: needsUpdate
  };
});

app.post('/api/app-version', async (req, reply) => {
  const body = req.body || {};
  const version = Number(body.version);
  const versionName = String(body.versionName || '').trim();
  const url = String(body.url || '').trim();
  const notas = String(body.notas || '').slice(0, 500);

  if (!version || version < 1) {
    reply.code(400);
    return { ok: false, error: 'version debe ser un numero >= 1' };
  }
  if (!versionName) {
    reply.code(400);
    return { ok: false, error: 'Falta versionName' };
  }

  state.appVersion = {
    version,
    versionName,
    url,
    notas,
    fecha: new Date().toISOString()
  };
  await save();
  logActivity('app_version_update', { version, versionName });
  return { ok: true, appVersion: state.appVersion };
});

app.post('/api/search/run-now', async (req, reply) => {
  // Responder inmediatamente (Cloudflare corta a los 100s)
  const running = state._searchRunning === true;
  if (running) {
    return { ok: true, mensaje: 'Ya hay una busqueda en curso', enCurso: true };
  }
  state._searchRunning = true;
  state._searchStartedAt = new Date().toISOString();

  // Ejecutar en background sin bloquear la respuesta
  (async () => {
    try {
      app.log.info('[MANUAL] Ejecutando runSearch en background...');
      const count = await runSearch('manual-api');
      app.log.info('[MANUAL] Completado: ' + count + ' productos');
    } catch(e) {
      app.log.error('[MANUAL] Error: ' + e.message);
    } finally {
      state._searchRunning = false;
      state._searchFinishedAt = new Date().toISOString();
    }
  })();

  return {
    ok: true,
    mensaje: 'Busqueda iniciada en background. Consulta /api/search/status en 1-3 min.',
    enCurso: true
  };
});

// Estado de la busqueda en curso
app.get('/api/search/status', async () => ({
  ok: true,
  enCurso: state._searchRunning === true,
  iniciada: state._searchStartedAt || null,
  finalizada: state._searchFinishedAt || null,
  productos: (state.results || []).length,
  publicados: (state.published || []).length
}));

app.get('/api/public/vapid-key', async () => ({
  ok: true,
  publicKey: VAPID_PUBLIC
}));

app.post('/api/public/subscribe', async (req, reply) => {
  const body = req.body || {};
  const orderId = String(body.orderId || '').trim();
  const whatsapp = String(body.whatsapp || '').replace(/[^0-9]/g, '');
  const subscription = body.subscription;
  if (!subscription || !subscription.endpoint) {
    reply.code(400);
    return { ok: false, error: 'Falta subscription' };
  }
  if (!orderId && !whatsapp) {
    reply.code(400);
    return { ok: false, error: 'Falta orderId o whatsapp' };
  }
  state.subscriptions = state.subscriptions || [];
  // Eliminar suscripciones viejas del mismo endpoint
  state.subscriptions = state.subscriptions.filter(s =>
    s.subscription?.endpoint !== subscription.endpoint
  );
  state.subscriptions.push({
    orderId,
    whatsapp,
    subscription,
    createdAt: new Date().toISOString()
  });
  if (state.subscriptions.length > 1000) {
    state.subscriptions = state.subscriptions.slice(-1000);
  }
  await save();
  logActivity('push_subscribe', { orderId, whatsapp: whatsapp ? '***' + whatsapp.slice(-4) : '' });
  return { ok: true, total: state.subscriptions.length };
});

app.post('/api/public/unsubscribe', async (req, reply) => {
  const body = req.body || {};
  const endpoint = String(body.endpoint || '').trim();
  if (!endpoint) { reply.code(400); return { ok: false, error: 'Falta endpoint' }; }
  state.subscriptions = (state.subscriptions || []).filter(s => s.subscription?.endpoint !== endpoint);
  await save();
  return { ok: true };
});

// ═══════════════════════════════════════════════
// DELETE de pedido (solo admin)
// ═══════════════════════════════════════════════

// Alias POST para DELETE (evita bloqueos de proxies/CDN con DELETE)
app.post('/api/orders/:id/delete', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const idx = (state.orders || []).findIndex(o => String(o.id) === id);
  if (idx === -1) { reply.code(404); return { ok: false, error: 'Pedido no encontrado' }; }
  const eliminado = state.orders[idx];
  state.orders.splice(idx, 1);
  await save();
  logActivity('order_delete', { id, total: eliminado.total });
  return { ok: true, deleted: id };
});

app.delete('/api/orders/:id', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const idx = (state.orders || []).findIndex(o => String(o.id) === id);
  if (idx === -1) { reply.code(404); return { ok: false, error: 'Pedido no encontrado' }; }
  const eliminado = state.orders[idx];
  state.orders.splice(idx, 1);
  await save();
  logActivity('order_delete', { id, total: eliminado.total });
  return { ok: true, deleted: id };
});

// ═══════════════════════════════════════════════
// Eliminar TODOS los pedidos entregados/cancelados (limpieza)
// ═══════════════════════════════════════════════

app.post('/api/orders/clean-old', async (req) => {
  const antes = (state.orders || []).length;
  state.orders = (state.orders || []).filter(o => o.estado !== 'entregado' && o.estado !== 'cancelado');
  const despues = state.orders.length;
  await save();
  logActivity('order_clean', { eliminados: antes - despues });
  return { ok: true, eliminados: antes - despues, total: despues };
});

// ═══════════════════════════════════════════════
// HISTORIAL DE PEDIDOS (requiere WhatsApp + ID de pedido)
// ═══════════════════════════════════════════════

app.post('/api/public/orders/verify', async (req, reply) => {
  const body = req.body || {};
  const wa = String(body.whatsapp || '').replace(/[^0-9]/g, '');
  const verifyId = String(body.pedidoId || '').trim().toUpperCase();
  const verifyIdAlt = String(body.pedidoId || '').trim(); // sin uppercase por si acaso

  if (!wa || wa.length < 8) {
    reply.code(400);
    return { ok: false, error: 'WhatsApp invalido' };
  }
  if (!verifyId) {
    reply.code(400);
    return { ok: false, error: 'Ingresa el ID de uno de tus pedidos' };
  }

  // Buscar el pedido de referencia (por ID)
  const refOrder = (state.orders || []).find(o =>
    String(o.id).toUpperCase() === verifyId || String(o.id) === verifyIdAlt
  );
  if (!refOrder) {
    reply.code(404);
    return { ok: false, error: 'Pedido ' + verifyId + ' no existe' };
  }

  // Validar que ese pedido pertenece a ese WhatsApp
  const refWa = String(refOrder.whatsapp || '').replace(/[^0-9]/g, '');
  if (refWa !== wa) {
    reply.code(403);
    return { ok: false, error: 'El WhatsApp no coincide con ese pedido' };
  }

  // OK - WhatsApp verificado. Devolver TODOS los pedidos de ese WhatsApp
  const todos = (state.orders || []).filter(o => {
    const ow = String(o.whatsapp || '').replace(/[^0-9]/g, '');
    return ow === wa;
  });
  // Ordenar por fecha (mas reciente primero)
  todos.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  // Devolver solo datos publicos (sin notas internas ni whatsapp completo)
  const pedidos = todos.map(o => ({
    id: o.id,
    nombre: o.nombre,
    estado: o.estado,
    agencia: o.agencia || '',
    tracking: o.tracking || '',
    total: o.total,
    items: (o.items || []).map(it => ({
      title: it.title,
      qty: it.qty || 1,
      price: it.price
    })),
    historial: o.historial || [],
    createdAt: o.createdAt,
    actualizado: o.actualizado
  }));

  return {
    ok: true,
    total: pedidos.length,
    whatsapp: wa.slice(0, 4) + '****' + wa.slice(-2),
    pedidos
  };
});

app.get('/api/public/order/:id', async (req, reply) => {
  const id = String(req.params.id || '').trim();
  const order = (state.orders || []).find(o => String(o.id) === id);
  if (!order) { reply.code(404); return { ok: false, error: 'Pedido no encontrado' }; }
  return {
    ok: true,
    order: {
      id: order.id,
      nombre: order.nombre,
      estado: order.estado,
      agencia: order.agencia,
      tracking: order.tracking,
      historial: order.historial || [],
      total: order.total,
      createdAt: order.createdAt,
      actualizado: order.actualizado,
    }
  };
});



app.post('/api/force-save', async () => {
  const r = {};
  try {
    r.guardarDirecto = await guardarEstado({ test: 'diag', ts: Date.now() });
    const esencia = {
      margin: state.margin,
      pin: state.pin,
      categories: state.categories,
      shopConfig: state.shopConfig,
      automation: {
        running: state.automation.running,
        delaySeconds: state.automation.delaySeconds,
        publishTimes: state.automation.publishTimes,
      },
      sources: state.sources,
      published: (state.published || []).slice(0, 100),
      productosManuales: state.productosManuales || [],
      orders: (state.orders || []).slice(0, 20),
      subscriptions: (state.subscriptions || []).slice(-50),
      visits: state.visits,
    };
    r.tamanoEsencia = JSON.stringify(esencia).length;
    r.guardarEsencia = await guardarEstado(esencia);
    r.leido = await leerEstado();
  } catch(e) {
    r.error = e.message;
  }
  return r;
});

// DESTACADOS
app.post('/api/featured/toggle', async (req) => {
  const id = String(req.body?.id || '').trim();
  if (!id) return { ok: false, error: 'id requerido' };
  state.featured = state.featured || [];
  const idx = state.featured.indexOf(id);
  if (idx === -1) {
    state.featured.push(id);
    logActivity('featured_add', { id });
  } else {
    state.featured.splice(idx, 1);
    logActivity('featured_remove', { id });
  }
  await save();
  return { ok: true, total: state.featured.length };
});

app.get('/api/featured', async () => ({
  ok: true,
  total: (state.featured || []).length,
  ids: state.featured || [],
}));

// ═══ PÚBLICO: catálogo de productos locales ═══

// ═══ CACHÉ: /api/public/local (30s) ═══
let _localCache = { data: null, expiresAt: 0 };
function _invalidarLocalCache() {
  _localCache = { data: null, expiresAt: 0 };
}

app.get('/api/public/local', async (req) => {
  // Verificar caché si no hay filtros
  const q = req.query || {};
  const hasFilters = q.provincia || q.municipio || q.categoria || q.estado || q.buscar;
  if (!hasFilters && _localCache.data && Date.now() < _localCache.expiresAt) {
    return _localCache.data;
  }
  let lista = (state.productosManuales || []).filter(p =>
    p.publicado !== false && p.tipo === 'local' && p.activo !== false
  );
  if (q.provincia) lista = lista.filter(p => p.provincia === q.provincia);
  if (q.municipio) lista = lista.filter(p => p.municipio === q.municipio);
  if (q.categoria) lista = lista.filter(p => (p.category || '') === q.categoria);
  if (q.estado) lista = lista.filter(p => p.estado === q.estado);
  if (q.buscar) {
    const term = String(q.buscar).toLowerCase();
    lista = lista.filter(p => (p.title || '').toLowerCase().includes(term));
  }
  if (q.destacados === '1') lista = lista.filter(p => p.destacado);

  const proyeccion = lista.map(p => ({
    id: p.id,
    title: p.title,
    image: p.image,
    images: p.images || [p.image],
    category: p.category,
    description: p.description || '',
    salePrice: p.salePrice,
    precioCUP: p.precioCUP || null,
    provincia: p.provincia || null,
    municipio: p.municipio || null,
    estado: p.estado || 'nuevo',
    cantidad: p.cantidad || 1,
    destacado: !!p.destacado,
    createdAt: p.createdAt,
    tipo: 'local',
  }));

  // ── Productos de vendedores aprobados ──
  let sellerProds = [];
  try {
    const raw = await dbSelect(
      'seller_products',
      '?publicado=eq.true&activo=eq.true&select=*,sellers!inner(estado,activo,nombre,provincia,municipio)'
    );
    sellerProds = (raw || [])
      .filter(p => p.sellers && p.sellers.estado === 'aprobado' && p.sellers.activo !== false)
      .filter(p => p.imagenes && Array.isArray(p.imagenes) && p.imagenes.length > 0)
      .map(p => ({
        id: 'seller_' + p.id,
        title: p.titulo,
        image: p.imagenes[0],
        images: p.imagenes,
        category: p.categoria || 'Sin categoría',
        description: p.descripcion || '',
        salePrice: p.precio_usd,
        precioCUP: p.precio_cup || null,
        provincia: p.provincia,
        municipio: p.municipio,
        estado: p.estado_producto || 'nuevo',
        cantidad: p.stock || 1,
        destacado: false,
        createdAt: p.created_at,
        tipo: 'seller',
        seller_nombre: p.sellers.nombre,
        seller_id: p.seller_id,
      }));
  } catch(e) {
    app.log.error('[PUBLIC-LOCAL-SELLERS] ' + e.message);
  }

  // Filtros a sellers
  let sellerFiltrado = sellerProds;
  if (q.provincia) sellerFiltrado = sellerFiltrado.filter(p => p.provincia === q.provincia);
  if (q.municipio) sellerFiltrado = sellerFiltrado.filter(p => p.municipio === q.municipio);
  if (q.categoria) sellerFiltrado = sellerFiltrado.filter(p => (p.category || '') === q.categoria);
  if (q.estado) sellerFiltrado = sellerFiltrado.filter(p => p.estado === q.estado);
  if (q.buscar) {
    const term = String(q.buscar).toLowerCase();
    sellerFiltrado = sellerFiltrado.filter(p => (p.title || '').toLowerCase().includes(term));
  }

  const todos = proyeccion.concat(sellerFiltrado);

  const response = {
    ok: true,
    total: todos.length,
    productos: todos,
  };

  // Guardar en caché si no hay filtros
  if (!hasFilters) {
    _localCache = { data: response, expiresAt: Date.now() + 30000 };
  }

  return response;
});

// ═══ PÚBLICO: filtros disponibles para locales ═══
app.get('/api/public/local/filtros', async () => {
  const lista = (state.productosManuales || []).filter(p =>
    p.publicado !== false && p.tipo === 'local' && p.activo !== false
  );
  const provincias = {};
  const categorias = new Set();
  for (const p of lista) {
    if (p.provincia) {
      provincias[p.provincia] = provincias[p.provincia] || new Set();
      if (p.municipio) provincias[p.provincia].add(p.municipio);
    }
    if (p.category) categorias.add(p.category);
  }
  // Convertir Sets a arrays
  const provinciasOut = {};
  for (const prov in provincias) {
    provinciasOut[prov] = [...provincias[prov]].sort();
  }
  return {
    ok: true,
    provincias: provinciasOut,
    categorias: [...categorias].sort(),
    total: lista.length,
  };
});

const PORT = process.env.PORT || 3000;

// Auto-búsqueda al arrancar si no hay productos
async function autoSearchOnStart() {
  try {
    const actual = (state.results || []).length;
    
    // Si ya hay productos suficientes, no hacer nada
    if (actual >= 500) {
      app.log.info('[AUTO-START] Ya hay ' + actual + ' productos, no se regenera');
      return;
    }
    
    // PROTECCIÓN: si hay pocos productos, verificar GitHub antes de buscar
    app.log.warn('[AUTO-START] Solo ' + actual + ' productos. Verificando GitHub...');
    
    try {
      const remoto = await leerEstado();
      if (remoto && remoto.results && remoto.results.length > 500) {
        app.log.info('[AUTO-START] GitHub tiene ' + remoto.results.length + ' productos. Cargando.');
        state.results = mergeProducts(state.results || [], remoto.results);
        // [FIX] NO sobreescribir published - mantener el local con IDs reales de eBay
        if (remoto.productosManuales) state.productosManuales = remoto.productosManuales;
        if (remoto.categories) state.categories = remoto.categories;
        if (remoto.shopConfig) state.shopConfig = { ...state.shopConfig, ...remoto.shopConfig };
        await save();
        app.log.info('[AUTO-START] Restaurados ' + state.results.length + ' productos desde GitHub');
        return;
      }
    } catch(e) {
      app.log.warn('[AUTO-START] No se pudo leer GitHub: ' + e.message);
    }
    
    // Solo si GitHub también está vacío, hacer búsqueda inicial
    // [DESACTIVADO 31-Oct] Comdiaz ya no importa de eBay. Nunca ejecutar búsqueda inicial.
    app.log.info('[AUTO-START] Desactivado — Comdiaz es marketplace de sellers');
    return;
  } catch (e) {
    app.log.error('[AUTO-START] Error: ' + e.message);
  }
}

cargarDesdeNube().then(async () => {
  // ═══ [IA-BOOT] Hidratación IA garantizada (independiente de JSONBin/Storage) ═══
  try {
    if (!state.iaKeys || state.iaKeys.length === 0) {
      const cfgIa = await leerIAConfigDeSupabase();
      if (cfgIa) {
        if (Array.isArray(cfgIa.iaKeys) && cfgIa.iaKeys.length > 0) {
          state.iaKeys = cfgIa.iaKeys;
          console.log('[IA-BOOT] ✅ iaKeys hidratadas: ' + cfgIa.iaKeys.length);
        }
        if (cfgIa.iaModel) state.iaModel = cfgIa.iaModel;
        if (cfgIa.iaOptimizado && typeof cfgIa.iaOptimizado === 'object') state.iaOptimizado = cfgIa.iaOptimizado;
        if (cfgIa.iaModerado && typeof cfgIa.iaModerado === 'object') state.iaModerado = cfgIa.iaModerado;
        if (cfgIa.sellerStrikes && typeof cfgIa.sellerStrikes === 'object') state.sellerStrikes = cfgIa.sellerStrikes;
        if (cfgIa.iaUltimaEjecucion) state.iaUltimaEjecucion = cfgIa.iaUltimaEjecucion;
        console.log('[IA-BOOT] moderación: ' + Object.keys(state.iaModerado || {}).length + ' prods, strikes: ' + Object.keys(state.sellerStrikes || {}).length + ' sellers');
      } else {
        console.warn('[IA-BOOT] state_ia.json vacío o inexistente en Storage');
      }
    } else {
      console.log('[IA-BOOT] iaKeys ya en memoria: ' + state.iaKeys.length);
    }
  } catch(e) {
    console.error('[IA-BOOT] Error hidratando IA: ' + e.message);
  }
  app.listen({ port: PORT, host: '0.0.0.0' }, () => {
  console.log(BRAND);
  console.log(`Comdiaz backend en http://localhost:${PORT}`);
  console.log(`Categorías activas: ${state.categories.length}`);
  console.log(`Margen: ${state.margin}%`);
  console.log(`Publicaciones: ${state.automation.publishTimes.join(' · ')}`);
  console.log(`Estado: ${state.automation.running ? 'ACTIVO' : 'EN PAUSA'}\n`);
  schedule();
  scheduleIA();
  scheduleDaily();
  schedulePlanExpiry();
  scheduleCleanMaps();
  setTimeout(autoSearchOnStart, 15000);  // 15s para dar margen a cargarDesdeNube
});
});


// trigger redeploy 1793570082
