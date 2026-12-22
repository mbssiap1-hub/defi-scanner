# DEFI SCANNER

Robot de trading **virtuel** et autonome sur BTC et ETH. Aucun portefeuille, aucune signature, aucun ordre réel.

Interface : https://defi-scanner-cloud.mbssiap1.workers.dev/

## Stratégie : suivi de tendance

Une décision par jour UTC, sur les clôtures quotidiennes, pour chaque actif :

1. Compter combien des moyennes à 50, 100, 150 et 200 jours sont sous le dernier cours (0 à 4).
2. Exposition = ce nombre / 4, réduite si la volatilité annualisée sur 30 jours dépasse 40 %.
3. Chaque actif reçoit au plus la moitié du portefeuille. Le reste est en liquide. Pas de levier.
4. Un ordre n'est passé que si l'écart atteint 10 % du portefeuille, ou si l'exposition tombe à zéro (vente totale, même à perte).

Hypothèses de coût : 0,3 % + 0,05 € par ordre, sur un réseau de couche 2. Le change euro/dollar est ignoré.

## Résultats simulés

`NODE_USE_ENV_PROXY=1 node tools/backtest-trend.mjs` rejoue le code du robot sur les prix Coinbase. Résultats au 22/12/2026, capital de 200 € :

| Année | Robot | BTC + ETH conservés |
|---|---|---|
| 2018 (dès le 10/03) | -13,4 % | -71,1 % |
| 2019 | +44,8 % | +46,2 % |
| 2020 | +129,7 % | +389,2 % |
| 2021 | +50,1 % | +228,8 % |
| 2022 | -18,3 % | -65,9 % |
| 2023 | +56,9 % | +123,3 % |
| 2024 | +53,2 % | +83,4 % |
| 2025 | +4,1 % | -8,6 % |
| 2026 | -1,9 % | -49,2 % |
| **Baisse maximale** | **31,2 %** | **78,9 %** |

Sélection : 12 familles de stratégies (conservation, moyennes, croisements, cassures, momentum, achats de baisse, RSI, rotation entre 24 cryptos...) classées sur 2018-2022, puis contrôlées sur 2023-2026 avec les archives Binance. Les achats de baisse, dont l'ancienne stratégie Bollinger, étaient les plus faibles.

**Limites :**
- BTC et ETH sont choisis en sachant qu'ils ont survécu et monté.
- L'essentiel des gains vient de 2019-2021 et 2023-2024. 2025-2026 est presque nul.
- Sur 30 jours glissants, le robot n'est en gain que 42 % du temps. Sur un an, 81 %. Pire année glissante : -29 %.
- Avec 0,8 % de frais ou une exécution un jour plus tard, le gain annuel 2023-2026 passe de 26 % à environ 21 % et 18 %.
- Aucun gain futur n'est garanti.

## Fonctionnement

| Fichier | Rôle |
|---|---|
| `src/trend.mjs` | Signal et calcul des ordres, commun au robot et au backtest |
| `src/trend-data.mjs` | Clôtures quotidiennes Coinbase (secours : Kraken), prix d'exécution DexScreener sur Base |
| `src/trend-state.js` | Durable Object `TrendState` : compte virtuel, ordres, historique |
| `src/index.js`, `src/dashboard.js` | Routage, cron et tableau de bord |

- Cron horaire (`5 * * * *`). Le premier passage réussi du jour décide, les suivants actualisent la valeur ou réessaient après une panne.
- Si DexScreener est indisponible, le prix courant de la plateforme (Coinbase ou Kraken) est utilisé.
- Aucun ordre si une clôture manque ou si le prix sur Base s'écarte de plus de 1,5 % du prix de référence.
- API : `GET /api/bot/status`, `POST /api/bot/start`, `/stop`, `/cycle`.

## Tests

`node --test tests/*.test.mjs` (Node 22.13 ou plus récent)

---

# Archive : simulation Bollinger PEPE / DOGE

Remplacée le 22/12/2026 : testée sur 11 autres jetons, elle perdait sur les 11. Ses données et ses routes `/api/paper/*` et `/api/market/status` sont conservées, sans cycle automatique.

### Architecture de l'ancienne simulation

| Fichier | Rôle |
|---|---|
| `src/index.js` | Routage HTTP du Worker |
| `src/market-state.js` | Durable Object `MarketState` : collecte et stockage des prix et bougies |
| `src/market-data.mjs` | Fonctions pures : contrats suivis, choix du pool, lecture OHLCV, agrégation |
| `src/paper-state.js` | Durable Object `PaperState` : compte virtuel, positions, cycles |
| `src/bollinger55.mjs` | Bandes, cible 55 %, frais, backtest |
| `src/dashboard.js` | Tableau de bord |

`index.html`, `sw.js`, `src/strategy.mjs` (V2) et `src/geckoterminal.mjs` sont d'anciennes versions que le Worker n'utilise plus.

### API

- `GET /api/health`, `GET /api/market/status`, `GET /api/bollinger55/backtest`, `GET /api/paper/status`
- `POST /api/paper/start`, `/stop`, `/refresh-market`
- `POST /api/paper/tick` : actualise le marché (au plus toutes les 5 minutes), puis exécute un cycle

### Données

- Les jetons sont identifiés par **contrat**, jamais par symbole.
  - PEPE : `0x6982508145454ce325ddbe47a25d4ec3d2311933`
  - DOGE : `0x35a532d376ffd9a705d0bb319532837337a398e7` (WDOGE). DOGE n'existe pas nativement sur Ethereum. Le 22/12/2026, WDOGE était le seul représentant liquide, à environ 2 % du cours du DOGE. Le jeton nommé « DOGE » (`0x4206…668f`) était mort.
- Gaz : nœud public Ethereum en lecture seule (`eth_gasPrice`).
- Prix : DexScreener. Bougies 10 min : DexPaprika (secret `DEXPAPRIKA_API_KEY`, 7 jours d'historique avec le plan gratuit). Conservation : 30 jours.
- Un créneau sans bougie est un créneau sans échange. Il n'est jamais comblé.
- Pools de moins de 100 000 $ de liquidité refusés. Prix de plus de 20 minutes refusés à l'achat.

### Stratégie (depuis le 22/12/2026)

Bollinger 20 / **2,5σ** sur bougies clôturées de **4 h**, alignées sur l'heure UTC.

- Achat au prix du marché, dans l'heure qui suit la clôture, si la dernière bougie touche la bande basse, sauf si le prix a dépassé la cible ou si la cible ne couvre pas les frais.
- Vente à la **bande haute** de la bougie précédente, uniquement si le résultat net est positif. Pas de stop-loss.
- Capital 200 €, mise **100 €**, 1 position. Frais 0,8 % + gaz mesuré par côté (plancher 0,30 €, 1 € par défaut sans mesure récente).
- Les positions ouvertes avant ce changement gardent leurs règles d'origine (2σ, 55 %).

#### Pourquoi ces réglages

Backtest PEPE/WETH, bougies horaires GeckoTerminal, 09/07 au 22/12/2026, capital 200 €, frais 0,8 % + 0,30 € par côté. 144 variantes comparées sur les 60 % les plus anciens, puis vérifiées sur les 40 % récents.

| Règles (4 h, mise 100 €) | Total | Choix | Vérification | Baisse max. |
|---|---|---|---|---|
| Anciennes : 2σ, 55 % | -4,7 % | -3,9 % | -6,1 % | |
| **Retenues : 2,5σ, bande haute** | **+23,5 %** | +10,8 % | +10,7 % | 16,7 % |
| 100 € de PEPE conservés | +29,7 % | | | |

**Limites :** 11 ventes seulement, un seul jeton, un marché globalement haussier (PEPE +59 %). Conserver du PEPE a rapporté davantage. Les ventes ne se font qu'en gain, donc 100 % de ventes gagnantes ne signifie rien : les pertes restent dans les positions ouvertes. Aucune rentabilité future n'est démontrée.

### Quotas

Le plan gratuit autorise 100 000 lignes écrites par jour. Une bougie en coûte 2. Le dépassement du 21/12/2026 venait de la réécriture complète de l'historique à chaque passage. La collecte est maintenant incrémentale. Plus aucun cycle automatique : le cron pilote uniquement le robot de tendance.
