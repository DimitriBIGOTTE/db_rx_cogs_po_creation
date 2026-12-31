# RX COGS - PO Creation

Projet SDF (Account Customization) pour `customscript_db_mr_rx_po_creation`.
Seul le fichier JS est déployé : le script record, ses paramètres et ses déploiements ne sont pas modifiés.
Le nouveau paramètre est donc à créer à la main (étape 2).

## 1. Vérifier le chemin du fichier

Le JS doit remplacer celui déjà lié au script record (onglet Scripts > Script File).
Chemin prévu ici : `/SuiteScripts/db_rx_cogs_po_creation/db_mr_create_PO_VRX.js`.

Si le dossier ou le nom diffère dans NetSuite, déplacer / renommer le fichier sous
`src/FileCabinet/SuiteScripts` et reporter le chemin dans `src/deploy.xml`.
Sinon NetSuite crée un second fichier et le script continue d'utiliser l'ancien.

## 2. Créer le paramètre du surcoût semi-cerclé (avant de déployer)

Sur le script record, onglet Parameters > New Parameter :

- Label : `RX COGS - Semi-rimless amount`
- ID : `_mr_rx_cogs_semirim_amount` (donne `custscript_mr_rx_cogs_semirim_amount`)
- Type : Decimal Number

Puis renseigner le montant **en euros, par verre** sur chaque déploiement : 2.07 (0 si aucun surcoût).
Le script le convertit dans la devise du PO, au taux NetSuite de la date du PO.
Le montant RX Kit (`custscript_mr_rx_cogs_rxkit_amount`) est lui aussi en euros et converti de la même façon.
Si le paramètre est vide, les SO avec monture semi-cerclée passent en KO.

## 3. Déployer (sandbox d'abord)

    suitecloud account:setup
    suitecloud project:validate --server
    suitecloud project:deploy --dryrun
    suitecloud project:deploy

## Optionnel : versionner aussi le script record

    suitecloud object:import --type mapreducescript --scriptid customscript_db_mr_rx_po_creation --destinationfolder /Objects --excludefiles
