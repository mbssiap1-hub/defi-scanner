# DEFI SCANNER
Application web statique de suivi de marchés et simulation uniquement.

## Interface web
L'interface graphique est servie directement par le Worker Cloudflare à la racine : https://defi-scanner-cloud.mbssiap1.workers.dev/ . Les routes `/api/*` sont servies par le même Worker. GitHub Pages n'est pas nécessaire pour l'interface actuelle.
L'application peut être ajoutée à l'écran d'accueil Android depuis Chrome.

## Limites
Données publiques DexScreener en USD. Valorisation EUR simplifiée, sans taux FX vérifié. Frais 0,6 % par côté utilisés uniquement comme hypothèse. Gaz, slippage et impact de marché non modélisés. Les données se rafraîchissent lorsque la page est ouverte. Pas de wallet, pas de clés privées, aucun ordre réel.

## État opérationnel Cloudflare

Le déclencheur Cron a été suspendu le 21 décembre 2026 après dépassement du quota gratuit d’écritures Durable Objects. Ne pas réactiver de collecte planifiée avant d’avoir réduit les écritures et validé les quotas. Les endpoints qui lisent les Durable Objects peuvent rester indisponibles jusqu’au rétablissement du quota.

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

La stratégie `src/strategy.mjs` est appelée par le Worker Cloudflare pour le backtesting historique. L'interface `index.html` possède une section de consultation des résultats et un champ pour configurer l'URL HTTPS du Worker. La connexion doit être vérifiée depuis le navigateur. Les garde-fous du simulateur ne remplacent pas un backtest complet avec historiques OHLCV fiables, frais réellement configurés par réseau, slippage et tests hors échantillon. Aucune utilisation avec des fonds réels n'est prévue à ce stade.


## Données historiques OHLCV

Le module `src/geckoterminal.mjs` ajoute un adaptateur en lecture seule vers l'API publique GeckoTerminal v2. Il récupère les bougies 5 minutes d'un pool DEX, écarte la bougie 5 minutes encore ouverte, puis agrège les données en bougies 10 minutes pour le moteur `src/strategy.mjs`. Les réseaux actuellement mappés sont Ethereum, Solana, Base, Arbitrum, Optimism, Polygon, BNB Chain et Avalanche.

L'API publique GeckoTerminal est en bêta, ses limites d'appels peuvent varier et la documentation indique un plafond d'environ 10 appels par minute selon la charge. L'adaptateur doit donc être appelé à la demande, avec cache et limitation de fréquence, et non une fois par token à chaque rafraîchissement du scanner. Voir https://api.geckoterminal.com/docs/index.html.

Le backtest hybride demande au moins 150 bougies 10 minutes pour disposer de l'historique nécessaire aux indicateurs 30 minutes. Les résultats restent une simulation : les frais, le slippage et le gaz doivent être configurés selon le réseau et le pool. L'adaptateur GeckoTerminal reste indépendant du collecteur DexPaprika déjà utilisé par le Worker. Il n'est pas appelé automatiquement par le backtest. Aucun de ces modules ne déclenche d'ordre.


## Interface de backtesting

La page affiche une section « Backtesting historique ». Si le Worker n'est pas servi sur le même domaine que la page, renseigner son URL HTTPS `workers.dev` dans « Connexion au Worker Cloudflare », puis utiliser « Enregistrer et tester ». La vérification appelle `GET /api/health`. Le bouton « Lancer le test » appelle ensuite `GET /api/backtest`. L'URL est conservée dans le stockage local du navigateur. Sur GitHub Pages, l'URL du Worker doit donc être renseignée, car `/api/backtest` n'est pas automatiquement routé vers Cloudflare.
