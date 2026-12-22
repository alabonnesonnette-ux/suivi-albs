# Suivi ALBS

Outil interne de la conciergerie **À La Bonne Sonnette** : litiges, suivis logement, audits, ménages, prospects.

En ligne : https://suivi-albs.netlify.app

## Comment c'est organisé

- `site/` : l'application elle-même (c'est ce dossier que Netlify met en ligne).
  - `index.html` : toute l'appli (affichage + logique).
  - `sw.js`, `manifest.webmanifest`, icônes : pour l'installer comme une appli sur téléphone.
  - `_headers` : réglages d'affichage pour Netlify.
- `supabase/functions/rappels/` : la fonction qui envoie les rappels (elle tourne chez Supabase, pas sur Netlify).
- `supabase/functions/lodgify/` : la fonction qui récupère les logements et les réservations Lodgify (entrées / sorties). Elle tourne chez Supabase ; la clé Lodgify est un secret Supabase `LODGIFY_API_KEY`, jamais dans ce dépôt.
- `supabase/functions/bilan-qualite-voyageurs/` : la fonction qui prépare chaque matin les messages voyageurs Lodgify de la veille pour l'agent qualité (Make). Lecture seule.
- `netlify.toml` : dit à Netlify de publier le dossier `site`.

## Pour faire une modification

Demande-la à Claude en lui donnant ce dépôt (`alabonnesonnette-ux/suivi-albs`).
Dès qu'une modification est enregistrée ici, Netlify met le site à jour tout seul en 1 à 2 minutes.
Toutes les anciennes versions restent dans l'historique : on peut toujours revenir en arrière.

**Ne plus glisser de dossier à la main sur Netlify** : la version en ligne doit toujours venir d'ici.

## Données

Les données (logements, dossiers, ménages…) sont dans Supabase, pas dans ce dépôt.
Modifier le code ne touche pas aux données.

Les codes secrets (clés Supabase privées, secret des rappels, clé Lodgify) ne doivent jamais être mis dans ce dépôt.

## Installer la connexion Lodgify (une seule fois)

1. Lodgify : Paramètres → API publique → copier la clé API.
2. Supabase : Edge Functions → « Deploy a new function » → « Via Editor », nom `lodgify`, coller le contenu de `supabase/functions/lodgify/index.ts`, déployer. Dans les réglages de la fonction, désactiver « Verify JWT » (la fonction vérifie elle-même que la demande vient de l'appli connectée ou de la synchro programmée).
3. Supabase : Edge Functions → Secrets → ajouter `LODGIFY_API_KEY` avec la clé Lodgify.
4. Dans l'appli : Mon compte → « 📅 Calendriers Lodgify » → « Synchroniser maintenant ». Ensuite l'appli se met à jour toute seule toutes les 15 minutes tant qu'elle est ouverte.
5. (Conseillé) Pour que la synchro tourne aussi quand personne n'a l'appli ouverte :
   - Supabase → Edge Functions → Secrets : ajouter `LODGIFY_CRON` avec une phrase inventée (ex. une suite de mots sans espace).
   - Supabase → SQL Editor → coller le bloc ci-dessous en remplaçant `PHRASE_ICI` par cette même phrase, puis « Run ».

```sql
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('lodgify-15min', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://ptgdohwnlvreuheemmrm.supabase.co/functions/v1/lodgify',
    headers := jsonb_build_object('Content-Type','application/json','apikey','sb_publishable_rMjlkAlmmallLBPbul0i2A_AQPpSMU6','x-cron-secret','PHRASE_ICI'),
    body := '{}'::jsonb)
$$);
```

Pour l'arrêter : `select cron.unschedule('lodgify-15min');`

## Installer le bilan voyageurs pour l'agent qualité (une seule fois)

1. Supabase : Edge Functions → « Deploy a new function » → « Via Editor », nom `bilan-qualite-voyageurs`, coller le contenu de `supabase/functions/bilan-qualite-voyageurs/index.ts`, déployer.
2. Dans les réglages de cette fonction, désactiver « Verify JWT » (la fonction vérifie elle-même le code secret).
3. Supabase : Edge Functions → Secrets → ajouter `BILAN_SECRET` avec une longue phrase inventée, sans espace ni accent (20 caractères minimum). `LODGIFY_API_KEY` est déjà en place.
4. Dans Make : enregistrer cette même phrase dans une connexion HTTP « API key », en-tête `x-bilan-secret`, limitée à `https://ptgdohwnlvreuheemmrm.supabase.co`.

La fonction lit les séjours en cours, ceux terminés depuis 14 jours au plus, les arrivées des 7 prochains jours et les dossiers modifiés depuis la veille. Elle retire les messages automatiques et masque les codes d'accès, mots de passe, téléphones, e-mails et liens.
