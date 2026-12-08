// Serveur de paiement Poupet Créations — version 6 (livraison à domicile ou en point relais Mondial Relay, livraison offerte dès 80 € aussi sur sacs et petits objets, adresse et téléphone enregistrés, catalogue relu automatiquement sur le site)
// Variables Railway : STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SITE_URL, PB_URL, PB_CLE
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const Stripe = require('stripe');
let catalog = require('./catalog.json'); // catalogue de secours, remplacé par celui du site dès qu'il est lu

const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const SITES = (process.env.SITE_URL || 'https://poupetcreations.fr,https://www.poupetcreations.fr')
  .split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
if (!SITES.includes('https://poupetcreations.fr')) SITES.push('https://poupetcreations.fr');
if (!SITES.includes('https://www.poupetcreations.fr')) SITES.push('https://www.poupetcreations.fr');
const PB_URL = (process.env.PB_URL || 'https://poupetcreations.fr/.sfs-be').replace(/\/$/, '');
const PB_CLE = process.env.PB_CLE || '';
const MIN_RATIO = Number(process.env.MIN_RATIO || 0.6); // garde-fou : prix payé >= 60 % du prix catalogue
const eur = (n) => Math.round(n * 100) / 100;

// ---------- Catalogue : relu sur le site toutes les 5 minutes ----------
const CATALOGUE_URL = process.env.CATALOGUE_URL || 'https://poupetcreations.fr/catalogue-paiement.json';
const LIVRAISON_URL = CATALOGUE_URL.replace('catalogue-paiement.json', 'livraison-paiement.json');
let REGLES = { autres: { tarif: 7.9, seuil_gratuit: 80 }, petits_objets: 7.9, sacs: 7.9, petit_luminaire: 20, grand_luminaire: 50, seuil_grand_luminaire: 140, pays: ['FR'] };
async function rafraichirLivraison() {
  try {
    const r = await fetch(LIVRAISON_URL + '?t=' + Date.now(), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    const ok = d && d.autres && [d.autres.tarif, d.autres.seuil_gratuit, d.petits_objets, d.sacs, d.petit_luminaire, d.grand_luminaire, d.seuil_grand_luminaire].every(n => Number.isFinite(Number(n)) && Number(n) >= 0) && Array.isArray(d.pays) && d.pays.length;
    if (!ok) throw new Error('règles de livraison invalides, ignorées');
    REGLES = d;
    console.log('Règles de livraison mises à jour');
  } catch (err) {
    console.error('Règles de livraison non mises à jour :', err.message);
  }
}
let catalogueMaj = null; // date de la dernière lecture réussie
async function rafraichirCatalogue() {
  try {
    const r = await fetch(CATALOGUE_URL + '?t=' + Date.now(), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    const ids = Object.keys(data || {});
    const valide = ids.length >= 30 && ids.every(id => data[id] && Number(data[id].price) > 0 && typeof data[id].category === 'string');
    if (!valide) throw new Error('catalogue reçu incomplet, ignoré');
    catalog = data;
    catalogueMaj = new Date().toISOString();
    console.log('Catalogue mis à jour :', ids.length, 'produits');
  } catch (err) {
    console.error('Catalogue non mis à jour (on garde le précédent) :', err.message);
  }
}

const app = express();
app.use(cors({ origin: (o, cb) => cb(null, !o || SITES.includes(o)) }));

// ---------- Webhook Stripe (corps brut obligatoire, avant express.json) ----------
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Signature webhook invalide:', err.message);
    return res.status(400).send('Signature invalide');
  }
  try {
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const s = event.data.object;
      if (s.payment_status === 'paid') await enregistrerCommande(s);
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook erreur:', err.message);
    res.status(500).json({ error: 'À rejouer' }); // Stripe réessaiera
  }
});

app.use(express.json({ limit: '100kb' }));

app.get('/', (req, res) => res.json({ status: 'ok', message: 'Poupet Stripe Server', version: 6 }));
app.get('/health', (req, res) => res.json({ status: 'ok', version: 6, produits: Object.keys(catalog).length, catalogue_maj: catalogueMaj }));

// ---------- Vérification d'un paiement (page « Merci ») ----------
app.get('/session-status', async (req, res) => {
  try {
    const id = String(req.query.id || '');
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) return res.status(400).json({ error: 'id invalide' });
    const s = await stripe.checkout.sessions.retrieve(id);
    res.json({ paid: s.payment_status === 'paid', amount: (s.amount_total || 0) / 100 });
  } catch (err) { res.status(404).json({ paid: false }); }
});

// ---------- Livraison : mêmes règles que le panier ----------
function calculerLivraison(lignes, sousTotal) {
  const lum = lignes.filter(l => l.category === 'luminaires');
  if (lum.length) return lum.some(l => l.price > REGLES.seuil_grand_luminaire) ? REGLES.grand_luminaire : REGLES.petit_luminaire;
  // Hors luminaires (sacs et petits objets compris) : livraison offerte au-dessus du seuil, sinon frais fixes
  if (sousTotal >= REGLES.autres.seuil_gratuit) return 0;
  if (lignes.some(l => l.category === 'sacs')) return REGLES.sacs;
  if (lignes.some(l => ['obj-13','obj-14','obj-15','obj-16','obj-17','obj-18','obj-19','obj-20','obj-21'].includes(l.id))) return REGLES.petits_objets;
  return REGLES.autres.tarif;
}

// ---------- Code promo : relu dans la base à chaque paiement ----------
async function lireCode(code) {
  const c = String(code).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const q = new URLSearchParams({ filter: `code = "${c}"`, code: c, perPage: '1' });
  const r = await fetch(`${PB_URL}/api/collections/codes_reduction/records?${q}`);
  if (!r.ok) throw new Error('Code introuvable');
  const rec = (await r.json()).items[0];
  const now = Date.now();
  if (!rec || !rec.actif) return null;
  if (rec.date_debut && new Date(rec.date_debut).getTime() > now) return null;
  if (rec.date_fin && new Date(rec.date_fin).getTime() + 86400000 < now) return null;
  if (rec.limite_utilisations > 0 && (rec.utilisations || 0) >= rec.limite_utilisations) return null;
  return rec;
}

// ---------- Création de la page de paiement ----------
app.post('/create-checkout-session', async (req, res) => {
  try {
    const { items, code, siteUrl } = req.body || {};
    const modeLiv = (req.body && req.body.livraison_mode) === 'relais' ? 'relais' : 'domicile';
    const pointRelais = String((req.body && req.body.point_relais) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const origin = req.headers.origin;
    const site = SITES.includes(origin) ? origin : SITES.includes(String(siteUrl || '').replace(/\/$/, '')) ? String(siteUrl).replace(/\/$/, '') : null;
    if (!site) return res.status(403).json({ error: 'Adresse non autorisée' });
    if (!Array.isArray(items) || !items.length || items.length > 40) return res.status(400).json({ error: 'Panier invalide' });

    const lignes = [];
    for (const it of items) {
      const ref = catalog[it.id];
      const qty = Number(it.qty);
      const prix = Number(it.price);
      if (!ref) return res.status(400).json({ error: `Produit indisponible au paiement direct : ${String(it.name || it.id).slice(0, 60)}` });
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) return res.status(400).json({ error: 'Quantité invalide' });
      if (!Number.isFinite(prix) || prix < eur(ref.price * MIN_RATIO) || prix > ref.price * 5) {
        return res.status(400).json({ error: 'Prix incohérent pour ' + String(it.name || it.id).slice(0, 60) });
      }
      lignes.push({ id: it.id, category: ref.category, price: eur(prix), qty, name: String(it.name || it.id).slice(0, 120),
        img: typeof it.img === 'string' && it.img.startsWith('https://') ? it.img : undefined,
        description: String(it.description || '').slice(0, 480) });
    }

    const sousTotal = eur(lignes.reduce((s, l) => s + l.price * l.qty, 0));
    let remise = 0, codeValide = null;
    if (code) {
      const rec = await lireCode(code);
      if (!rec) return res.status(400).json({ error: 'Ce code n’est plus valable.' });
      if (rec.montant_minimum > 0 && sousTotal < rec.montant_minimum) return res.status(400).json({ error: 'Montant minimum non atteint pour ce code.' });
      remise = rec.type === 'pourcentage' ? eur(sousTotal * rec.valeur / 100) : Math.min(rec.valeur, sousTotal);
      codeValide = rec.code;
    }
    if (modeLiv === 'relais') {
      if (lignes.some(l => l.category === 'luminaires')) return res.status(400).json({ error: 'Les luminaires sont livrés à domicile uniquement.' });
      if (pointRelais.length < 5) return res.status(400).json({ error: 'Indiquez votre point relais Mondial Relay.' });
    }
    const livraison = calculerLivraison(lignes, sousTotal);
    if (sousTotal - remise + livraison < 0.5) return res.status(400).json({ error: 'Montant trop faible' });

    const params = {
      mode: 'payment',
      line_items: lignes.map(l => ({
        price_data: { currency: 'eur', unit_amount: Math.round(l.price * 100),
          product_data: { name: l.name, ...(l.img ? { images: [l.img] } : {}), ...(l.description ? { description: l.description } : {}) } },
        quantity: l.qty })),
      success_url: `${site}/?page=thank-you&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${site}/?paiement=annule`,
      billing_address_collection: 'required',
      shipping_address_collection: { allowed_countries: REGLES.pays },
      phone_number_collection: { enabled: true },
      locale: 'fr',
      ...(modeLiv === 'relais' ? { custom_text: { shipping_address: { message: 'Indiquez votre adresse personnelle. Votre colis sera livré au point relais Mondial Relay choisi dans votre panier.' } } } : {}),
      metadata: { mode_livraison: modeLiv, point_relais: modeLiv === 'relais' ? pointRelais : '', code_promo: codeValide || '', livraison: String(livraison), panier: lignes.map(l => `${l.id}x${l.qty}`).join(',').slice(0, 480) },
    };
    if (livraison > 0) {
      params.shipping_options = [{ shipping_rate_data: { type: 'fixed_amount', display_name: modeLiv === 'relais' ? 'Livraison en point relais Mondial Relay' : 'Livraison',
        fixed_amount: { amount: Math.round(livraison * 100), currency: 'eur' } } }];
    }
    if (remise > 0) {
      const coupon = await stripe.coupons.create({ amount_off: Math.round(remise * 100), currency: 'eur', duration: 'once', name: `Code ${codeValide}` });
      params.discounts = [{ coupon: coupon.id }];
    }
    const session = await stripe.checkout.sessions.create(params);
    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe error:', err.message);
    res.status(500).json({ error: 'Paiement indisponible, réessayez.' });
  }
});

// ---------- Commande enregistrée seulement une fois payée ----------
function formaterAdresse(s) {
  const sd = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details || null;
  const ad = (sd && sd.address) || (s.customer_details && s.customer_details.address) || null;
  if (!ad) return '';
  const nom = (sd && sd.name) || (s.customer_details && s.customer_details.name) || '';
  return [nom, ad.line1, ad.line2, [ad.postal_code, ad.city].filter(Boolean).join(' '), ad.country].filter(Boolean).join('\n');
}
function adresseCommande(s) {
  const base = formaterAdresse(s);
  const point = s.metadata && s.metadata.point_relais;
  if (s.metadata && s.metadata.mode_livraison === 'relais' && point) return ('POINT RELAIS MONDIAL RELAY : ' + point + '\n\nClient :\n' + base).slice(0, 900);
  return base;
}
async function lignesLisibles(s) {
  try {
    const li = await stripe.checkout.sessions.listLineItems(s.id, { limit: 100 });
    return li.data.map(l => `${l.quantity} x ${l.description} (${((l.amount_total || 0) / 100).toFixed(2).replace('.', ',')} EUR)`).join(' | ');
  } catch (e) { return ''; }
}
async function enregistrerCommande(s) {
  const enc = { 'Content-Type': 'application/json' };
  const lisible = await lignesLisibles(s);
  const r = await fetch(`${PB_URL}/api/collections/paiements_stripe/records`, { method: 'POST', headers: enc, body: JSON.stringify({
    id: crypto.createHash('sha1').update(s.id).digest('hex').slice(0, 15), session: s.id, statut: 'payee', montant: (s.amount_total || 0) / 100,
    email: s.customer_details && s.customer_details.email || '', nom: s.customer_details && s.customer_details.name || '',
    telephone: s.customer_details && s.customer_details.phone || '', adresse: adresseCommande(s),
    code_promo: s.metadata && s.metadata.code_promo || '', livraison: Number(s.metadata && s.metadata.livraison || 0),
    details: (lisible || (s.metadata && s.metadata.panier) || '').slice(0, 1800), cle: PB_CLE }) });
  if (!r.ok) {
    const txt = await r.text();
    if (/unique|already|exists/i.test(txt)) return; // déjà enregistrée
    throw new Error('Enregistrement impossible : ' + r.status);
  }
  const code = s.metadata && s.metadata.code_promo;
  if (code) {
    const rec = await lireCodeBrut(code);
    if (rec) await fetch(`${PB_URL}/api/collections/codes_reduction/records/${rec.id}`, { method: 'PATCH', headers: enc, body: JSON.stringify({ utilisations: (rec.utilisations || 0) + 1 }) });
  }
}
async function lireCodeBrut(code) {
  const c = String(code).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const q = new URLSearchParams({ filter: `code = "${c}"`, code: c, perPage: '1' });
  const r = await fetch(`${PB_URL}/api/collections/codes_reduction/records?${q}`);
  return r.ok ? (await r.json()).items[0] : null;
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Serveur Poupet v6 démarré sur le port ' + PORT));
rafraichirCatalogue();
rafraichirLivraison();
setInterval(() => { rafraichirCatalogue(); rafraichirLivraison(); }, 5 * 60 * 1000);
rafraichirLivraison();
setInterval(() => { rafraichirCatalogue(); rafraichirLivraison(); }, 5 * 60 * 1000);
