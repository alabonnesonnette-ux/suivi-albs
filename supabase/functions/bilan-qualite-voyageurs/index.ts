// Fonction Supabase « bilan-qualite-voyageurs » — prépare, pour l'agent qualité (Make), les messages voyageurs Lodgify de la veille.
// LECTURE SEULE : elle n'envoie aucun message et ne modifie ni Lodgify ni les données de l'appli.
// Secrets Supabase (Edge Functions → Secrets) :
//   LODGIFY_API_KEY : déjà utilisé par la fonction « lodgify »
//   BILAN_SECRET    : une longue phrase inventée (20 caractères minimum), à remettre dans Make (en-tête x-bilan-secret)
// Appel : GET ou POST, en-tête « x-bilan-secret ». Option : ?jour=AAAA-MM-JJ (par défaut : hier, heure de Paris).

const API = "https://api.lodgify.com";
const JOUR = 864e5;
const PAGE = 50;
const DUREE_MAX = 100_000; // on rend la main avant la limite de Supabase et de Make
const TEXTE_MAX = 60_000;

// ---------- dates (heure de Paris) ----------
const jourParis = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
/** Instant exact (UTC) de minuit à Paris, changements d'heure compris */
export function minuitParis(jour: string): Date {
  for (const h of [1, 2]) {
    const d = new Date(Date.parse(jour + "T00:00:00Z") - h * 36e5);
    const heure = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", hourCycle: "h23" }).format(d);
    if (jourParis(d) === jour && heure === "00") return d;
  }
  throw new Error("date invalide");
}
export const plusJours = (jour: string, n: number) => new Date(Date.parse(jour + "T12:00:00Z") + n * JOUR).toISOString().slice(0, 10);
/** Lodgify donne les dates des messages en UTC, sans le préciser */
const dateMsg = (s: unknown) => { const t = String(s || ""); return new Date(/(Z|[+-]\d\d:?\d\d)$/.test(t) ? t : t + "Z"); };
const fr = (iso: unknown) => String(iso || "").slice(0, 10).split("-").reverse().join("/");
const heureFr = (d: Date) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(d);

// ---------- textes ----------
export function texteBrut(html: unknown): string {
  return String(html ?? "")
    .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/div>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'").replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}
/** Retire liens, e-mails, téléphones, codes d'accès et mots de passe : ils ne doivent jamais arriver dans WhatsApp */
export function masquer(t: string): string {
  return t
    .replace(/https?:\/\/\S+|www\.\S+/gi, "[lien]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[e-mail]")
    .replace(/((?:mot de passe|password|passwort|contraseña|mdp|wi-?fi key|clé wi-?fi)[^\S\n]*(?:est|is|ist|es|:|=)*[^\S\n]*)\S+/gi, "$1[masqué]")
    .replace(/\+?\d(?:[\s.\-()]?\d){7,}/g, "[téléphone]")
    .split("\n").map((l) => /\b(codes?|digicode|pin|clés?|cl[eé]f?s?|keys?|key ?box|bo[iî]te|schl[uü]ssel\w*|llaves?|chiave|portail|badge)\b/i.test(l) ? l.replace(/\b[A-Z]?\d{3,8}[A-Z#*]?\b/g, "[code]") : l).join("\n");
}
const court = (t: string, n: number) => t.length > n ? t.slice(0, n) + "…" : t;
/** Messages programmés (arrivée, confirmation…) : Lodgify y laisse la marque de ses variables */
const automatique = (m: any) => /data-redactor-type=["']?variable/i.test(String(m?.message || ""));

// ---------- Lodgify ----------
type Lire = (chemin: string) => Promise<any>;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
function lecteur(cle: string): Lire {
  return async (chemin) => {
    for (let essai = 0; ; essai++) {
      const r = await fetch(API + chemin, { headers: { "X-ApiKey": cle, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return r.json();
      await r.body?.cancel();
      if ((r.status === 429 || r.status >= 500) && essai < 3) { await pause(1000 * 2 ** essai); continue; }
      throw new Error("Lodgify " + r.status + " sur " + chemin.split("?")[0]);
    }
  };
}
const elements = (x: any): any[] => Array.isArray(x) ? x : (x?.items || []);
async function pages(lire: Lire, base: string, max: number, stop?: (i: any[]) => boolean) {
  const out: any[] = [];
  for (let p = 1; p <= max; p++) {
    const it = elements(await lire(`${base}${base.includes("?") ? "&" : "?"}page=${p}&size=${PAGE}`));
    out.push(...it);
    if (it.length < PAGE || stop?.(it)) return { items: out, complet: true };
  }
  return { items: out, complet: false };
}

export async function preparer(lire: Lire, jour: string, maintenant = new Date()) {
  const debut = minuitParis(jour), fin = minuitParis(plusJours(jour, 1));
  const limite = Date.now() + DUREE_MAX;
  const avant = plusJours(jour, -14), apres = plusJours(jour, 7);

  // 1. séjours suivis : en cours, partis depuis 14 jours au plus, arrivée dans les 7 jours, et tout dossier modifié depuis la veille
  const [logements, enCours, passes, aVenir, modifies] = await Promise.all([
    pages(lire, "/v2/properties", 20),
    pages(lire, "/v2/reservations/bookings?stayFilter=Current", 20),
    pages(lire, "/v2/reservations/bookings?stayFilter=Historic", 20, (l) => l.every((b) => String(b.departure || "") < avant)),
    pages(lire, "/v2/reservations/bookings?stayFilter=Upcoming", 40),
    pages(lire, `/v2/reservations/bookings?stayFilter=All&updatedSince=${encodeURIComponent(debut.toISOString().slice(0, 19) + "Z")}`, 20),
  ]);
  const noms = new Map(logements.items.map((p) => [String(p.id), String(p.name || p.internal_name || p.id)]));
  const suivis = [
    ...enCours.items,
    ...passes.items.filter((b) => String(b.departure || "").slice(0, 10) >= avant),
    ...aVenir.items.filter((b) => String(b.arrival || "").slice(0, 10) <= apres),
    ...modifies.items,
  ];
  const fils = new Map<string, any>();
  for (const b of suivis) {
    if (!b?.thread_uid || b.is_deleted || /^(declined|open)$/i.test(String(b.status || ""))) continue;
    if (!fils.has(b.thread_uid)) fils.set(b.thread_uid, b);
  }

  // 2. conversations, 5 à la fois
  const file = [...fils.values()];
  const blocs: { premier: number; texte: string }[] = [];
  let nonLues = 0;
  async function ouvrier() {
    for (let b = file.shift(); b; b = file.shift()) {
      if (Date.now() > limite) { nonLues++; continue; }
      try {
        const th = await lire("/v2/messaging/" + encodeURIComponent(b.thread_uid));
        const vus = new Set<string>();
        const msgs = (Array.isArray(th?.messages) ? th.messages : [])
          .map((m: any) => ({ m, d: dateMsg(m.date_created) }))
          .filter(({ m, d }: any) => !isNaN(+d) && !vus.has(String(m.message_id ?? m.id)) && vus.add(String(m.message_id ?? m.id)))
          .sort((x: any, y: any) => +x.d - +y.d);
        const duVoyageur = msgs.filter(({ m, d }: any) => m.type === "Renter" && d >= debut && d < fin);
        if (!duVoyageur.length) continue;
        const premier = +duVoyageur[0].d;
        // réponses de l'équipe : depuis le premier message du voyageur jusqu'à maintenant, sans les messages programmés
        const lignes = msgs
          .filter(({ m, d }: any) => (m.type === "Renter" && +d >= premier && d <= maintenant) || (m.type === "Owner" && +d >= premier && d <= maintenant && !automatique(m)))
          .map(({ m, d }: any) => {
            const t = court(masquer(texteBrut(m.message)), m.type === "Renter" ? 1500 : 600);
            const piece = m.attachments?.length ? " [pièce jointe]" : "";
            return t || piece ? `[${heureFr(d)}] ${m.type === "Renter" ? "VOYAGEUR" : "EQUIPE"} : ${t}${piece}` : "";
          }).filter(Boolean);
        if (!lignes.length) continue;
        blocs.push({ premier, texte: [
          "=== CONVERSATION LODGIFY ===",
          "Logement : " + (noms.get(String(b.property_id)) || "Logement à identifier"),
          "Voyageur : " + (b.guest?.name || th?.guest_name || "Voyageur à identifier"),
          `Séjour : du ${fr(b.arrival)} au ${fr(b.departure)}`,
          ...lignes, "=== FIN CONVERSATION ===",
        ].join("\n") });
      } catch (_e) { nonLues++; }
    }
  }
  await Promise.all(Array.from({ length: 5 }, ouvrier));

  // 3. texte prêt pour l'IA
  blocs.sort((x, y) => x.premier - y.premier);
  let texte = "", gardes = 0;
  for (const b of blocs) { if (texte.length + b.texte.length > TEXTE_MAX) break; texte += (texte ? "\n\n" : "") + b.texte; gardes++; }
  const listesCompletes = [logements, enCours, passes, aVenir, modifies].every((x) => x.complet);
  const complet = nonLues === 0 && gardes === blocs.length && listesCompletes;
  if (!complet) texte += "\n\n=== LECTURE LODGIFY INCOMPLETE : certaines conversations n'ont pas pu être lues ===";
  return { ok: true, jour, complet, sejours_suivis: fils.size, conversations: gardes, non_lues: nonLues + blocs.length - gardes, texte: texte.trim() };
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
async function memeSecret(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  return x.reduce((n, v, i) => n | (v ^ y[i]), 0) === 0;
}
export async function repondre(req: Request): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") return json({ erreur: "méthode refusée" }, 405);
  const secret = Deno.env.get("BILAN_SECRET") || "";
  if (secret.length < 20) return json({ erreur: "Le secret BILAN_SECRET est absent ou trop court (20 caractères minimum)." }, 503);
  if (!await memeSecret(req.headers.get("x-bilan-secret") || "", secret)) return json({ erreur: "non autorisé" }, 401);
  const cle = Deno.env.get("LODGIFY_API_KEY") || "";
  if (!cle) return json({ erreur: "La clé LODGIFY_API_KEY n'est pas enregistrée dans Supabase." }, 503);
  const hier = plusJours(jourParis(new Date()), -1);
  const jour = new URL(req.url).searchParams.get("jour") || hier;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(jour) || isNaN(Date.parse(jour)) || jour > jourParis(new Date())) return json({ erreur: "jour invalide" }, 400);
  try { return json(await preparer(lecteur(cle), jour)); }
  catch (e) { return json({ erreur: String((e as Error)?.message || e) }, 502); }
}
if (import.meta.main) Deno.serve(repondre);
