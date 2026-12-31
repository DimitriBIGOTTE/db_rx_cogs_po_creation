# RX COGS - PO Creation

Projet SDF (Account Customization) pour `customscript_db_mr_rx_po_creation`.
Seul le fichier JS est déployé : le script record, ses paramètres et ses déploiements ne sont pas modifiés.

## 1. Vérifier le chemin du fichier

Le JS doit remplacer celui déjà lié au script record (onglet Scripts > Script File).
Chemin prévu ici : `/SuiteScripts/MR_-_Create_PO_VRX.js`.

Si le dossier ou le nom diffère dans NetSuite, déplacer / renommer le fichier sous
`src/FileCabinet/SuiteScripts` et reporter le chemin dans `src/deploy.xml`.
Sinon NetSuite crée un second fichier et le script continue d'utiliser l'ancien.

## 2. Déployer (sandbox d'abord)

    suitecloud account:setup
    suitecloud project:validate --server
    suitecloud project:deploy --dryrun
    suitecloud project:deploy

## Optionnel : versionner aussi le script record

    suitecloud object:import --type mapreducescript --scriptid customscript_db_mr_rx_po_creation --destinationfolder /Objects --excludefiles
