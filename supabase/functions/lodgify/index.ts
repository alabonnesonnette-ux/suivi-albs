// Fonction Supabase « lodgify » — récupère les logements et les réservations Lodgify (Suivi ALBS)
// Secret à créer dans Supabase (Edge Functions → Secrets) : LODGIFY_API_KEY
// Pour la synchro programmée : secret LODGIFY_CRON (une phrase au choix), à remettre dans le bloc SQL du README
// La clé Lodgify ne doit JAMAIS être mise dans ce dépôt ni dans l'appli.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default; } catch { return ""; } })();
const sb = createClient(Deno.env.get("SUPABASE_URL")!, SERVICE, { auth: { persistSession: false } });
const KEY = Deno.env.get("LODGIFY_API_KEY") || "";
const API = "https://api.lodgify.com";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const day = (d: Date) => d.toISOString().slice(0, 10);

async function lg(path: string) {
  const r = await fetch(API + path, { headers: { "X-ApiKey": KEY, Accept: "application/json" } });
  if (!r.ok) throw new Error("Lodgify " + r.status + " sur " + path.split("?")[0]);
  return r.json();
}
async function lgPost(path: string, body: unknown) {
  const r = await fetch(API + path, { method: "POST", headers: { "X-ApiKey": KEY, Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error("Lodgify " + r.status + " sur " + path + (t ? " : " + t.slice(0, 200) : ""));
  try { return JSON.parse(t); } catch { return t; }
}
const itemsOf = (x: any): any[] => Array.isArray(x) ? x : (x?.items || x?.Items || []);

async function allPages(base: string, stop?: (items: any[]) => boolean, maxPages = 20) {
  const out: any[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = base.includes("?") ? "&" : "?";
    const items = itemsOf(await lg(`${base}${sep}page=${page}&size=50`));
    out.push(...items);
    if (items.length < 50 || (stop && stop(items))) break;
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const cs = req.headers.get("x-cron-secret") || "";
  const isCron = !!cs && [Deno.env.get("CRON_SECRET"), Deno.env.get("LODGIFY_CRON")].some((x) => !!x && x === cs);
  let userId = "";
  if (!isCron) {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data } = await sb.auth.getUser(tok);
    if (!data?.user) return json({ erreur: "non autorisé" }, 401);
    userId = data.user.id;
  }
  if (!KEY) return json({ erreur: "La clé Lodgify (LODGIFY_API_KEY) n'est pas encore enregistrée dans Supabase." }, 400);
  const body = await req.json().catch(() => ({}));

  // Messages d'une réservation (lecture / envoi) : réservé à l'équipe, appelé seulement quand on ouvre une réservation
  if (body?.action === "messages" || body?.action === "envoyer" || body?.action === "detail") {
    try {
      const { data: prof } = await sb.from("profiles").select("role").eq("id", userId).maybeSingle();
      if (prof?.role !== "equipe") return json({ erreur: "réservé à l'équipe" }, 403);
      const bid = String(body.id || "").replace(/^lg/, "");
      if (!/^\d+$/.test(bid)) return json({ erreur: "réservation inconnue" }, 400);
      if (body.action === "envoyer") {
        const texte = String(body.texte || "").trim();
        if (!texte) return json({ erreur: "message vide" }, 400);
        await lgPost(`/v1/reservation/booking/${bid}/messages`, [{ subject: "Message", message: texte, type: "Owner", send_notification: true }]);
        return json({ ok: true });
      }
      const bk = await lg(`/v2/reservations/bookings/${bid}`);
      // téléphone et e-mail : on les prend dans le détail de la réservation (plus complet que la liste) et on les garde
      // le téléphone peut être rangé à différents endroits selon la plateforme : on cherche partout
      const telDe = (g: any): string => {
        if (!g || typeof g !== "object") return "";
        const c = [g.phone, g.phone_number, g.phoneNumber, g.mobile, g.telephone, g.tel,
          ...(Array.isArray(g.phone_numbers) ? g.phone_numbers : []), ...(Array.isArray(g.phones) ? g.phones : [])];
        for (const x of c) { const v = typeof x === "object" && x ? (x.number || x.phone || x.value || "") : x; if (v && String(v).replace(/\D/g, "").length >= 6) return String(v).trim(); }
        return "";
      };
      let g = bk?.guest || {};
      let tel = telDe(g) || telDe(bk) || telDe(bk?.contact);
      let email = g.email || bk?.email || "";
      let v1: any = null;
      if (!tel) {
        try { v1 = await lg(`/v1/reservation/booking/${bid}`); } catch { v1 = null; }
        tel = telDe(v1?.guest) || telDe(v1) || "";
        email = email || v1?.guest?.email || "";
      }
      const champs = { v2: Object.keys(g || {}), v1: v1?.guest ? Object.keys(v1.guest) : [] };
      if (tel || email) {
        const { data: row } = await sb.from("docs").select("data").eq("coll", "resas").eq("id", "lg" + bid).maybeSingle();
        if (row) await sb.from("docs").update({ data: { ...row.data, tel: tel || row.data?.tel || "", email: email || row.data?.email || "" } }).eq("coll", "resas").eq("id", "lg" + bid);
      }
      if (body.action === "detail") return json({ ok: true, tel, email, champs, version: "2026-12-17-tel2" });
      const fil = bk?.thread_uid || bk?.thread_id || "";
      if (!fil) return json({ ok: true, messages: [], info: "Pas de conversation trouvée pour cette réservation." });
      const th = await lg(`/v2/messaging/${encodeURIComponent(fil)}`);
      const raw: any[] = Array.isArray(th?.messages) ? th.messages : [];
      const messages = raw.map((m: any) => ({
        texte: String(m.message ?? m.text ?? m.body ?? m.content ?? ""),
        date: m.created_at || m.date || m.sent_at || m.creation_date || m.created || "",
        de: String(m.type ?? m.sender_type ?? m.author_type ?? m.from ?? m.sender ?? ""),
        sujet: m.subject || "",
      })).sort((a, b) => String(a.date).localeCompare(String(b.date)));
      return json({ ok: true, messages, cles: raw[0] ? Object.keys(raw[0]) : [] });
    } catch (e) {
      return json({ erreur: String((e as any)?.message || e) }, 502);
    }
  }

  try {
    // 1. logements Lodgify
    const props = (await allPages("/v2/properties")).map((p: any) => ({ id: String(p.id), nom: String(p.name || p.internal_name || p.id) }));
    const pNom = new Map(props.map((p) => [p.id, p.nom]));

    // 2. réservations : en cours + à venir + parties depuis moins de 90 jours
    const limite = day(new Date(Date.now() - 90 * 864e5));
    const cur = await allPages("/v2/reservations/bookings?stayFilter=Current");
    const up = await allPages("/v2/reservations/bookings?stayFilter=Upcoming");
    const hist = await allPages("/v2/reservations/bookings?stayFilter=Historic", (items) => items.every((b: any) => String(b.departure || "") < limite), 10);
    const seen = new Set<string>();
    const rows: any[] = [];
    for (const b of [...cur, ...up, ...hist]) {
      const id = "lg" + b.id;
      if (seen.has(id) || !b.arrival || !b.departure || String(b.departure) < limite) continue;
      seen.add(id);
      const nb = (b.rooms || []).reduce((s: number, r: any) => s + (Number(r.people) || 0), 0);
      rows.push({
        coll: "resas", id,
        data: {
          pid: String(b.property_id ?? ""), pnom: pNom.get(String(b.property_id)) || "",
          arrivee: String(b.arrival).slice(0, 10), depart: String(b.departure).slice(0, 10),
          voyageur: b.guest?.name || "", nb: nb || null,
          statut: b.status || "", source: b.source || "", sourceTxt: b.source_text || "",
          tel: b.guest?.phone || (Array.isArray(b.guest?.phone_numbers) ? b.guest.phone_numbers[0] : "") || "",
          email: b.guest?.email || "",
          maj: new Date().toISOString(),
        },
      });
    }
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await sb.from("docs").upsert(rows.slice(i, i + 200), { onConflict: "coll,id" });
      if (error) throw error;
    }
    // 3. on efface les vieux séjours (partis depuis plus de 90 jours)
    const { data: old } = await sb.from("docs").select("id,data").eq("coll", "resas");
    const vieux = (old || []).filter((r: any) => String(r.data?.depart || "") < limite).map((r: any) => r.id);
    if (vieux.length) await sb.from("docs").delete().eq("coll", "resas").in("id", vieux);

    // 4. réglages : liste des logements Lodgify + date de la synchro (la correspondance choisie dans l'appli est gardée)
    const { data: cfg } = await sb.from("docs").select("data").eq("coll", "config").eq("id", "lodgify").maybeSingle();
    const data = { ...(cfg?.data || {}), proprietes: props, derniereSync: new Date().toISOString(), nbSejours: rows.length, erreur: null };
    await sb.from("docs").upsert({ coll: "config", id: "lodgify", data }, { onConflict: "coll,id" });
    return json({ ok: true, logements: props.length, sejours: rows.length });
  } catch (e) {
    const msg = String((e as any)?.message || e);
    try {
      const { data: cfg } = await sb.from("docs").select("data").eq("coll", "config").eq("id", "lodgify").maybeSingle();
      await sb.from("docs").upsert({ coll: "config", id: "lodgify", data: { ...(cfg?.data || {}), erreur: msg, erreurLe: new Date().toISOString() } }, { onConflict: "coll,id" });
    } catch { /* rien */ }
    return json({ erreur: msg }, 502);
  }
});
