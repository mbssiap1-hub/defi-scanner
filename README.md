# DEFI SCANNER
Application web statique de suivi de marchés et simulation uniquement.

## Publication gratuite
Dans GitHub : Settings → Pages → Deploy from a branch → main → /(root) → Save.
L'application peut ensuite être ajoutée à l'écran d'accueil Android depuis Chrome.

## Limites
Données publiques DexScreener en USD. Valorisation EUR simplifiée, sans taux FX vérifié. Frais 0,6 % par côté utilisés uniquement comme hypothèse. Gaz, slippage et impact de marché non modélisés. Les données se rafraîchissent lorsque la page est ouverte. Pas de wallet, pas de clés privées, aucun ordre réel.

## API Cloudflare en lecture seule

Le Worker Cloudflare expose les routes suivantes :
- `GET /api/health` : état du service.
- `GET /api/status` : derniers relevés et état de la dernière collecte.
- `GET /api/analysis` : vue consolidée par actif, avec prix, liquidité, volume et variations observées lorsque l'historique contient assez de relevés.
- `GET /api/test` : page de test manuel de collecte.
- `POST /api/collect` : déclenche une collecte manuelle, avec limitation de fréquence.

L'endpoint `/api/analysis` est destiné à une future intégration d'analyse en lecture seule. Les étiquettes de direction sont des règles simples, non des prévisions. Les variations calculées nécessitent des relevés espacés dans le temps. Aucune route ne permet d'envoyer un ordre ou de signer une transaction.


## Protections du simulateur (mise à jour)

- Le trading automatique est désactivé par défaut et doit être activé manuellement dans l'interface.
- Les entrées automatiques sont bloquées lorsque les variations récentes signalent un mouvement extrême : variation 5 min ≥ 4 %, 1 h ≥ 8 % ou 24 h ≥ 25 % en valeur absolue.
- Un arrêt de sécurité désactive les nouvelles entrées si la perte estimée depuis l'activation du mode automatique pour la journée atteint 4 €.
- Les sorties de protection des positions automatiques restent actives même lorsque les nouvelles entrées sont désactivées.
- Ces règles sont des garde-fous heuristiques, pas une preuve de rentabilité. Le portefeuille reste stocké localement dans le navigateur et les calculs dépendent des données publiques disponibles.

## Limites de validation

La stratégie `src/strategy.mjs` contient des indicateurs et une fonction de backtest, mais elle n'est pas encore reliée au scanner affiché dans `index.html`. Les garde-fous ci-dessus ne remplacent pas un backtest complet avec historiques OHLCV fiables, frais réellement configurés par réseau, slippage et tests hors échantillon. Aucune utilisation avec des fonds réels n'est prévue à ce stade.
