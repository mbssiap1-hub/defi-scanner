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
- Prix : DexScreener. Bougies 10 min : DexPaprika (secret `DEXPAPRIKA_API_KEY`, 7 jours d'historique avec le plan gratuit). Conservation : 30 jours.
- Un créneau sans bougie est un créneau sans échange. Il n'est jamais comblé.
- Pools de moins de 100 000 $ de liquidité refusés. Prix de plus de 20 minutes refusés à l'achat.

## Stratégie

Bollinger 20 / 2σ sur bougies clôturées de 30m, 1h, 2h et 4h, alignées sur l'heure UTC.

- Achat au prix du marché si la dernière bougie clôturée touche la bande basse, sauf si le prix a déjà dépassé la cible.
- Vente à 55 % du couloir de la bougie **précédente**, uniquement si le résultat net est positif. Pas de stop-loss.
- Capital 200 €, mise 25 €, 4 positions maximum, frais 0,8 % + 3 € de gaz par côté.

**Limite connue :** avec une mise de 25 €, les frais imposent une hausse d'environ 25,8 % pour qu'une position puisse se clôturer. Aucune rentabilité n'est démontrée.

## Quotas

Le plan gratuit autorise 100 000 lignes écrites par jour. Une bougie en coûte 2. Le dépassement du 21/12/2026 venait de la réécriture complète de l'historique à chaque passage. La collecte est maintenant incrémentale. Aucun cron n'est actif.

## Tests

`node --test tests/*.test.mjs` (Node 22.13 ou plus récent)
