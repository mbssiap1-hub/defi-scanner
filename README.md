# DEFI SCANNER

Scanner et simulateur virtuel (paper trading) pour DOGE et PEPE, exclusivement sur Ethereum Mainnet.
Aucun portefeuille, aucune signature, aucun ordre réel.

Interface : https://defi-scanner-cloud.mbssiap1.workers.dev/

## Architecture

| Fichier | Rôle |
|---|---|
| `src/index.js` | Routage HTTP du Worker |
| `src/market-state.js` | Durable Object `MarketState` : collecte et stockage des prix et bougies |
| `src/market-data.mjs` | Fonctions pures : contrats suivis, choix du pool, lecture OHLCV, agrégation |
| `src/paper-state.js` | Durable Object `PaperState` : compte virtuel, positions, cycles |
| `src/bollinger55.mjs` | Bandes, cible 55 %, frais, backtest |
| `src/dashboard.js` | Tableau de bord |

`index.html`, `sw.js`, `src/strategy.mjs` (V2) et `src/geckoterminal.mjs` sont d'anciennes versions que le Worker n'utilise plus.

## API

- `GET /api/health`, `GET /api/market/status`, `GET /api/bollinger55/backtest`, `GET /api/paper/status`
- `POST /api/paper/start`, `/stop`, `/refresh-market`
- `POST /api/paper/tick` : actualise le marché (au plus toutes les 5 minutes), puis exécute un cycle

## Données

- Les jetons sont identifiés par **contrat**, jamais par symbole.
  - PEPE : `0x6982508145454ce325ddbe47a25d4ec3d2311933`
  - DOGE : `0x35a532d376ffd9a705d0bb319532837337a398e7` (WDOGE). DOGE n'existe pas nativement sur Ethereum. Le 22/12/2026, WDOGE était le seul représentant liquide, à environ 2 % du cours du DOGE. Le jeton nommé « DOGE » (`0x4206…668f`) était mort.
- Gaz : nœud public Ethereum en lecture seule (`eth_gasPrice`).
- Prix : DexScreener. Bougies 10 min : DexPaprika (secret `DEXPAPRIKA_API_KEY`, 7 jours d'historique avec le plan gratuit). Conservation : 30 jours.
- Un créneau sans bougie est un créneau sans échange. Il n'est jamais comblé.
- Pools de moins de 100 000 $ de liquidité refusés. Prix de plus de 20 minutes refusés à l'achat.

## Stratégie (depuis le 22/12/2026)

Bollinger 20 / **2,5σ** sur bougies clôturées de **4 h**, alignées sur l'heure UTC.

- Achat au prix du marché, dans l'heure qui suit la clôture, si la dernière bougie touche la bande basse, sauf si le prix a dépassé la cible ou si la cible ne couvre pas les frais.
- Vente à la **bande haute** de la bougie précédente, uniquement si le résultat net est positif. Pas de stop-loss.
- Capital 200 €, mise **100 €**, 1 position. Frais 0,8 % + gaz mesuré par côté (plancher 0,30 €, 1 € par défaut sans mesure récente).
- Les positions ouvertes avant ce changement gardent leurs règles d'origine (2σ, 55 %).

### Pourquoi ces réglages

Backtest PEPE/WETH, bougies horaires GeckoTerminal, 09/07 au 22/12/2026, capital 200 €, frais 0,8 % + 0,30 € par côté. 144 variantes comparées sur les 60 % les plus anciens, puis vérifiées sur les 40 % récents.

| Règles (4 h, mise 100 €) | Total | Choix | Vérification | Baisse max. |
|---|---|---|---|---|
| Anciennes : 2σ, 55 % | -4,7 % | -3,9 % | -6,1 % | |
| **Retenues : 2,5σ, bande haute** | **+23,5 %** | +10,8 % | +10,7 % | 16,7 % |
| 100 € de PEPE conservés | +29,7 % | | | |

**Limites :** 11 ventes seulement, un seul jeton, un marché globalement haussier (PEPE +59 %). Conserver du PEPE a rapporté davantage. Les ventes ne se font qu'en gain, donc 100 % de ventes gagnantes ne signifie rien : les pertes restent dans les positions ouvertes. Aucune rentabilité future n'est démontrée.

## Quotas

Le plan gratuit autorise 100 000 lignes écrites par jour. Une bougie en coûte 2. Le dépassement du 21/12/2026 venait de la réécriture complète de l'historique à chaque passage. La collecte est maintenant incrémentale. Un cycle automatique a lieu aux minutes 5 et 35 de chaque heure si la simulation est active (moins de 2 000 écritures par jour estimées). Une simulation arrêtée ne collecte rien.

## Tests

`node --test tests/*.test.mjs` (Node 22.13 ou plus récent)
