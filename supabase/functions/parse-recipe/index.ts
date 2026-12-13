// Supabase Edge Function: parse-recipe
// Zet een recept om naar het app-format (2 personen) met de Claude API.
// Werkt met OF een URL (leest de pagina) OF 1-4 foto's (leest de afbeelding via vision)
// OF losse tekst (een zelf getypt/geplakt recept).
//
// Benodigde secret:  ANTHROPIC_API_KEY   (jouw Anthropic API-sleutel)
// Auto-aanwezig:      SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//
// Deploy met "Verify JWT" UIT (de functie doet zelf een lichte toegangscheck op basis
// van de gedeelde code/household).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "content-type": "application/json" },
  });
}

const SYS = `Je zet een recept om naar strikte JSON voor een boodschappen-app. Antwoord UITSLUITEND met JSON, geen uitleg, geen tekst eromheen.
Vorm:
{"title":"...","time":"ca. X min","meal":"ontbijt|lunch|diner|bbq|tussendoor","emoji":"één passende emoji","ing":[{"q":getal-of-null,"u":"eenheid-of-lege-string","n":"ingrediëntnaam","c":"groente|vlees|zuivel|pasta|pot|voorraad"}],"steps":["stap 1","stap 2"]}
Regels:
- Reken eerst alle maten om naar metrisch (zie MATEN) en reken daarna ALLE hoeveelheden om naar 2 personen (ook de getallen in de bereidingsstappen).
- c = supermarktcategorie: groente (groente & fruit), vlees (vlees & vis), zuivel (zuivel & gekoeld), pasta (pasta, rijst, aardappelen), pot (potten, blikken, sauzen), voorraad (noten, kruiden, olie, voorraad).
- q = getal (decimaal mag, bijv 0.5) of null als er geen hoeveelheid is (bijv "peper naar smaak").
- u = eenheid (g, ml, el, tl, teen, stuks, blik, ...) of lege string.
- TAAL: de bron kan in een andere taal staan (bijv. Engels, Spaans, Duits, Frans of Italiaans). Vertaal de ingrediëntnamen, de eenheden en ALLE bereidingsstappen altijd naar het Nederlands. Laat GEEN woorden uit de brontaal staan, behalve merknamen en bekende gerechtnamen. Verzin niets wat niet in de bron staat.
- MATEN: reken Amerikaanse en Britse maten om naar metrisch, ook in de bereidingsstappen. 1 tbsp = 1 el en 1 tsp = 1 tl (haal die niet door elkaar). 1 cup = 240 ml bij vloeistoffen; bij vaste ingrediënten reken je om naar gram (bijv. 1 cup gekookte rijst ≈ 160 g, 1 cup bloem ≈ 125 g). 1 oz ≈ 28 g, 1 lb ≈ 450 g, 1 stick boter = 115 g, 1 inch ≈ 2,5 cm. Temperaturen van °F naar °C (bijv. 350°F = 180°C, 425°F = 220°C). Rond af op praktische waarden.
- Als er meerdere foto's zijn, horen ze bij hetzelfde recept (bijv. voor- en achterkant); combineer de informatie.
- Neem ALLE bereidingsstappen over uit de bron, in dezelfde volgorde en met hetzelfde aantal stappen (de inhoud blijft gelijk; alleen de taal wordt Nederlands en de maten worden metrisch). Voeg stappen niet samen, vat ze niet in als één stap en sla er geen over — ook niet als een stap kort is.
- Titel: staat de bron in het Nederlands, neem de titel dan LETTERLIJK en EXACT over zoals die in de bron staat. Parafraseer 'm niet, vertaal geen woorden naar synoniemen en verzin geen alternatieve bewoording. Staat de bron in een andere taal, vertaal de titel dan naar natuurlijk Nederlands, maar laat bekende gerechtnamen ongewijzigd (bijv. "Pad Thai", "Tiramisu", "Baked oats", "Poke bowl").
- Lees de titel bij een foto extra zorgvuldig, letter voor letter — verward woorden niet met woorden die er ongeveer hetzelfde uitzien (bijv. "gerookte" is niet hetzelfde als "geroofde").
- Als een woord in de titel een lettergreep herhaalt (bijv. "zalmbonbons"), is dat vrijwel altijd opzettelijk en GEEN typfout — neem het exact zo over, verkort of "corrigeer" het niet.`;

const NO_RECIPE_RULE = `
- Staat er in de bron GEEN recept (bijv. alleen een korte omschrijving zonder ingrediënten, of "recept in het filmpje/in mijn bio"), antwoord dan uitsluitend met {"error":"geen recept"}. Verzin nooit zelf ingrediënten of stappen.`;

const MAX_IMAGES = 4;
const MAX_IG_IMAGE_BYTES = 1_500_000;
// fetch met een tijdslimiet: Instagram laat verzoeken van servers soms eindeloos hangen.
const fetchT = (u: string, o: RequestInit = {}, ms = 8000) => fetch(u, { ...o, signal: AbortSignal.timeout(ms) });
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

// instagram.com/p/CODE, /reel/CODE, /reels/CODE, /tv/CODE (ook met gebruikersnaam ervoor)
const IG_RE = /^https?:\/\/(?:www\.|m\.)?instagram\.com\/(?:[^\/?#]+\/)?(?:p|reels?|tv)\/([A-Za-z0-9_-]+)/i;

// Deellinks uit de Instagram-app (instagram.com/share/…, ook /share/reel/…) verwijzen door naar de
// echte post. Volg die doorverwijzing(en) tot we een /p/ of /reel/-link hebben.
const IG_SHARE_RE = /^https?:\/\/(?:www\.|m\.)?instagram\.com\/share\//i;
const isIgPost = (u: string) => IG_RE.test(u) && !IG_SHARE_RE.test(u);
async function resolveInstagramShare(url: string): Promise<string> {
  let u = url;
  for (let i = 0; i < 5 && !isIgPost(u); i++) {
    let r: Response;
    try { r = await fetchT(u, { redirect: "manual", headers: { "User-Agent": BROWSER_UA } }); }
    catch (_) { break; }
    const loc = r.headers.get("location");
    if (loc) {
      u = new URL(loc, u).toString();
      // Doorverwijzing naar de loginpagina: de echte post staat dan in ?next=
      try {
        const nxt = new URL(u).searchParams.get("next");
        if (nxt) u = new URL(nxt, "https://www.instagram.com").toString();
      } catch (_) { /* geen geldige URL */ }
      continue;
    }
    const html = await r.text().catch(() => "");
    const found = metaContent(html, "og:url")
      || (html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) || [])[1]
      || "";
    if (found && isIgPost(found)) { u = found; break; }
    const code = html.match(/instagram\.com\\?\/(?:p|reels?|tv)\\?\/([A-Za-z0-9_-]+)/i);
    if (code) u = "https://www.instagram.com/p/" + code[1] + "/";
    break;
  }
  return u;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  ).replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

function metaContent(html: string, prop: string): string {
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`, "i");
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`, "i");
  const m = html.match(a) || html.match(b);
  return m ? decodeEntities(m[1]) : "";
}

// Zoekt een schema.org "Recipe" in de <script type="application/ld+json">-blokken van een pagina.
// De meeste receptsites zetten het recept daar netjes gestructureerd in.
function findRecipeLd(html: string): any | null {
  const blocks = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  const isRecipe = (o: any) => {
    const t = o && o["@type"];
    return t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"));
  };
  const walk = (o: any, depth = 0): any | null => {
    if (!o || typeof o !== "object" || depth > 6) return null;
    if (isRecipe(o)) return o;
    const kids = Array.isArray(o) ? o : [o["@graph"], o.mainEntity, o.mainEntityOfPage].filter(Boolean);
    for (const k of kids) { const r = walk(k, depth + 1); if (r) return r; }
    return null;
  };
  for (const m of blocks) {
    try { const r = walk(JSON.parse(m[1].trim())); if (r) return r; } catch (_) { /* kapotte JSON-LD: overslaan */ }
  }
  return null;
}

function ldImage(img: any): string {
  if (!img) return "";
  if (typeof img === "string") return img;
  if (Array.isArray(img)) return ldImage(img[0]);
  return typeof img.url === "string" ? img.url : "";
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Instagram laat zonder inloggen weinig zien. Twee routes die meestal wel werken:
// 1) de openbare "embed"-pagina van een post (bevat de tekst onder de post),
// 2) de link-preview (og:description) die Instagram aan link-preview-bots geeft.
async function fetchInstagram(code: string, originalUrl: string): Promise<{ caption: string; image: string }> {
  let caption = "", image = "";
  try {
    const r = await fetchT(`https://www.instagram.com/p/${code}/embed/captioned/`, { headers: { "User-Agent": BROWSER_UA } });
    if (r.ok) {
      const html = await r.text();
      const cap = html.match(/<div class="Caption"[^>]*>([\s\S]*?)<div class="CaptionComments/i);
      if (cap) caption = htmlToText(cap[1]);
      const img = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/i) || html.match(/<img[^>]+class="EmbeddedMediaImage"[^>]*>/i);
      if (img && img[1]) image = decodeEntities(img[1]);
    }
  } catch (_) { /* volgende route proberen */ }
  if (caption.length < 80 || !image) {
    try {
      const r = await fetchT(originalUrl, { headers: { "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)" } });
      if (r.ok) {
        const html = await r.text();
        const desc = metaContent(html, "og:description") || metaContent(html, "description");
        if (desc.length > caption.length) caption = desc;
        if (!image) image = metaContent(html, "og:image");
      }
    } catch (_) { /* niets gevonden */ }
  }
  return { caption, image };
}

// Instagram-afbeeldingslinks verlopen na een paar dagen. Daarom halen we de afbeelding zelf op
// en geven we die mee aan de app, die 'm in de eigen Storage-bucket zet.
async function fetchImageData(url: string): Promise<{ data: string; mediaType: string } | null> {
  try {
    const r = await fetchT(url, { headers: { "User-Agent": BROWSER_UA } });
    if (!r.ok) return null;
    const type = (r.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
    if (!ALLOWED_MEDIA.has(type)) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > MAX_IG_IMAGE_BYTES) return null;
    return { data: toBase64(buf), mediaType: type };
  } catch (_) { return null; }
}
const ALLOWED_MEDIA = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    const url: string | undefined = body?.url;
    const images: Array<{ data: string; mediaType?: string }> | undefined = body?.images;
    const text: string | undefined = body?.text;
    const household: string | undefined = body?.household;

    const hasUrl = typeof url === "string" && /^https?:\/\//i.test(url);
    const hasImages = Array.isArray(images) && images.length > 0;
    const hasText = typeof text === "string" && text.trim().length > 0;
    if (!hasUrl && !hasImages && !hasText) return json({ error: "Geen link, foto of tekst meegegeven" }, 400);

    // Lichte toegangscontrole: de gedeelde code moet bestaan in de database
    // (dus iemand is ingelogd met het juiste wachtwoord). Bij twijfel: gewoon doorgaan.
    if (household) {
      try {
        const admin = createClient(
          Deno.env.get("SUPABASE_URL")!,
          Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
        );
        const { data, error } = await admin
          .from("app_kv").select("k").eq("household", household).limit(1);
        if (!error && (!data || data.length === 0)) {
          return json({ error: "Niet ingelogd (onbekende code)" }, 403);
        }
      } catch (_) { /* check faalt -> toch doorgaan */ }
    }

    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "AI niet geconfigureerd (ANTHROPIC_API_KEY ontbreekt)" }, 500);

    let userContent: any;
    let ogImage = "";
    let igImage = "";
    let isInstagram = false;

    if (hasImages) {
      const picked = images!.slice(0, MAX_IMAGES);
      const blocks: any[] = [];
      for (const im of picked) {
        if (!im || typeof im.data !== "string" || !im.data) continue;
        const mediaType = ALLOWED_MEDIA.has(im.mediaType || "") ? im.mediaType! : "image/jpeg";
        blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: im.data } });
      }
      if (!blocks.length) return json({ error: "Geen bruikbare foto's ontvangen" }, 400);
      blocks.push({ type: "text", text: "Lees het recept op deze foto('s) (bijv. uit een kookboek of tijdschrift) en zet het om naar het gevraagde JSON-format." });
      userContent = blocks;
    } else if (hasText) {
      userContent = "Zelf getypt/geplakt recept van de gebruiker:\n\n" + text!.slice(0, 12000);
    } else if (IG_RE.test(url!) || IG_SHARE_RE.test(url!)) {
      isInstagram = true;
      const postUrl = IG_SHARE_RE.test(url!) ? await resolveInstagramShare(url!) : url!;
      const m = isIgPost(postUrl) ? postUrl.match(IG_RE) : null;
      if (!m) {
        console.log("instagram share niet opgelost", { url, postUrl });
        return json({ error: "Deze Instagram-link kon niet geopend worden. Maak screenshots van het recept en gebruik \u{1F4F7} Foto, of kopieer de tekst onder de post naar \u270D\uFE0F Eigen recept." }, 422);
      }
      const code = m[1];
      const ig = await fetchInstagram(code, postUrl);
      console.log("instagram", { postUrl, captionLength: ig.caption.length, hasImage: !!ig.image });
      if (ig.caption.trim().length < 40) {
        return json({ error: "De tekst van deze Instagram-post kon niet gelezen worden. Maak screenshots van het recept en gebruik \u{1F4F7} Foto, of kopieer de tekst onder de post naar \u270D\uFE0F Eigen recept." }, 422);
      }
      igImage = ig.image;
      userContent = "Tekst onder een Instagram-post (" + url + "). Haal hier het recept uit; hashtags, emoji's en promotietekst negeer je.\n\n" + ig.caption.slice(0, 12000);
    } else {
      let html = "";
      try {
        const page = await fetchT(url!, { headers: { "User-Agent": BROWSER_UA } }, 15000);
        if (!page.ok) return json({ error: "Pagina niet bereikbaar (" + page.status + ")" }, 400);
        html = await page.text();
      } catch (_) {
        return json({ error: "Pagina niet bereikbaar" }, 400);
      }

      ogImage = metaContent(html, "og:image");

      // Eerst de gestructureerde receptdata (schema.org Recipe) proberen: precies en compleet.
      const ld = findRecipeLd(html);
      if (ld) {
        const img = ldImage(ld.image);
        if (img) ogImage = img;
        const slim = {
          name: ld.name, description: ld.description, recipeYield: ld.recipeYield,
          totalTime: ld.totalTime, prepTime: ld.prepTime, cookTime: ld.cookTime,
          recipeCategory: ld.recipeCategory, recipeIngredient: ld.recipeIngredient,
          recipeInstructions: ld.recipeInstructions,
        };
        userContent = "Gestructureerde receptgegevens (schema.org) van deze pagina (" + url + "). Let op recipeYield: dat is het aantal personen in de bron.\n\n" + JSON.stringify(slim).slice(0, 12000);
      } else {
        const text = htmlToText(html).replace(/\s+/g, " ").slice(0, 12000);
        userContent = "Recept van deze pagina (" + url + "):\n\n" + text;
      }
    }

    let resp: Response;
    try {
      resp = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 2000,
          system: SYS + NO_RECIPE_RULE,
          messages: [{ role: "user", content: userContent }],
        }),
      });
    } catch (e) {
      return json({ error: "AI niet bereikbaar" }, 502);
    }
    if (!resp.ok) {
      const t = await resp.text();
      return json({ error: "AI-fout " + resp.status + ": " + t.slice(0, 200) }, 502);
    }
    const data = await resp.json();
    const out = (data.content && data.content[0] && data.content[0].text) || "";
    const s = out.indexOf("{"), e = out.lastIndexOf("}");
    if (s < 0 || e < 0) return json({ error: "AI gaf geen bruikbaar recept terug" }, 502);
    let recipe: any;
    try { recipe = JSON.parse(out.slice(s, e + 1)); }
    catch (_) { return json({ error: "AI-antwoord niet leesbaar" }, 502); }
    if (recipe && recipe.error) {
      return json({ error: isInstagram
        ? "In deze Instagram-post staat het recept niet in de tekst (vaak staat het alleen in het filmpje). Maak screenshots van het recept en gebruik \u{1F4F7} Foto."
        : "Geen recept gevonden in de bron" }, 422);
    }
    if (hasUrl) {
      if (isInstagram) {
        const imageData = igImage ? await fetchImageData(igImage) : null;
        if (imageData) recipe.imageData = imageData;
      } else if (ogImage && !recipe.image) recipe.image = ogImage;
      recipe.source = url;
    }
    return json({ recipe });
  } catch (e) {
    return json({ error: String(e && (e as Error).message ? (e as Error).message : e) }, 500);
  }
});
