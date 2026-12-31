/**
 * DB|MR| RX COGS - PO CREATION (customscript_db_mr_rx_po_creation)
 *
 * Crée un Purchase Order VRX pour chaque Sales Order RX remonté par la recherche sauvegardée,
 * puis trace le résultat (OK / KO) dans customrecord_nov_po_vrx_process.
 *
 * La recherche doit remonter, pour chaque SO, la ligne d'en-tête (line = 0) et les lignes article.
 *
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 */
define(['N/currency', 'N/record', 'N/runtime', 'N/search'], (currency, record, runtime, search) => {

    const PARAMS = {
        SEARCH: 'custscript_mr_ss_pro_vrx_id',
        VENDOR: 'custscript_mr_vendor_pro_vrx_id',
        RX_KIT_AMOUNT: 'custscript_mr_rx_cogs_rxkit_amount',
        SEMI_RIMLESS_AMOUNT: 'custscript_mr_rx_cogs_semirim_amount',
        FORCED_LOCATION: 'custscript_mr_rx_cogs_force_location'
    };

    // Internal IDs propres au compte
    const PO_FORM_ID = 142;
    const VENDOR_SHIP_COUNTRY_ID = '105';
    const RX_ITEM_TYPE = {FRAME: '1', LENS: '2'};
    const RX_KIT_CODE_YES = '1';
    const IZY_SUBTYPE_SEMI_RIMLESS = '2'; // semi-cerclée
    const SURCHARGE_CURRENCY = 'EUR'; // devise des paramètres RX_KIT_AMOUNT et SEMI_RIMLESS_AMOUNT

    const MAPPING = {
        TYPE: 'customrecord_rx_subsidiary_mapping',
        SO_SUBSIDIARY: 'custrecord_rx_subsidiary_mapping_sub_so',
        SO_COUNTRY: 'custrecord_rx_subsidiary_mapping_ctry_so',
        SO_BRAND: 'custrecord_rx_subsidiary_mapping_bran_so',
        PO_SUBSIDIARY: 'custrecord_rx_subsidiary_mapping_sub_po',
        PO_CURRENCY: 'custrecord_rx_subsidiary_mapping_curr',
        PO_LOCATION: 'custrecord_rx_subsidiary_mapping_loc'
    };

    const PROCESS_LOG = {
        TYPE: 'customrecord_nov_po_vrx_process',
        SO: 'custrecord_nov_rx_so',
        STATUS: 'custrecord_nov_rx_so_statut',
        MESSAGE: 'custrecord_nov_so_rx_error',
        DATE: 'custrecord_nov_rx_so_process_date',
        VENDOR: 'custrecord_nov_rx_so_vendor'
    };

    // Pays dont le libellé diffère entre l'adresse et le segment "ship to country"
    const COUNTRY_ALIASES = {
        'czechia': 'Czech Republic',
        'slovakia': 'Slovak Republic',
        'réunion': 'Reunion Island',
        'türkiye': 'Turkey',
        'croatia': 'Croatia/Hrvatska'
    };

    /* ------------------------------------------------------------------ */
    /* Points d'entrée                                                     */
    /* ------------------------------------------------------------------ */

    const getInputData = () => search.load({id: getParam(PARAMS.SEARCH)});

    // Regroupement par internal ID du SO (un tranid peut exister dans plusieurs subsidiaries)
    const map = (context) => {
        const {values} = JSON.parse(context.value);
        context.write({key: values.internalid.value, value: values});
    };

    const reduce = (context) => {
        const soId = context.key;
        const state = {supplier: null, poId: null}; // renseigné au fil de l'eau, utilisé en cas d'erreur

        try {
            const rows = context.values.map((value) => JSON.parse(value));
            const poNumber = processSalesOrder(soId, rows, state);

            saveProcessLog(soId, 'OK', ` PO # ${poNumber}`, state.supplier);
            context.write({key: soId, value: 'OK'});
        } catch (e) {
            log.error(`SO ${soId}`, e);
            // PO déjà enregistré : on le signale pour éviter un doublon à la relance
            const prefix = state.poId ? `PO id ${state.poId} créé, erreur ensuite : ` : '';
            saveProcessLog(soId, 'KO', prefix + getErrorMessage(e), state.supplier);
            context.write({key: soId, value: 'KO'});
        }
    };

    const summarize = (summary) => {
        if (summary.inputSummary.error) {
            log.error('getInputData', summary.inputSummary.error);
        }
        [['map', summary.mapSummary], ['reduce', summary.reduceSummary]].forEach(([stage, stageSummary]) => {
            stageSummary.errors.iterator().each((key, error) => {
                log.error(`${stage} - clé ${key}`, error);
                return true;
            });
        });

        const totals = {OK: 0, KO: 0};
        summary.output.iterator().each((key, status) => {
            totals[status]++;
            return true;
        });
        log.audit('Traitement terminé', {...totals, usage: summary.usage, secondes: summary.seconds});
    };

    /* ------------------------------------------------------------------ */
    /* Création du PO                                                      */
    /* ------------------------------------------------------------------ */

    const processSalesOrder = (soId, rows, state) => {
        const vendorId = String(getParam(PARAMS.VENDOR));
        const header = rows.find((row) => String(row.line) === '0');
        if (!header) {
            throw new Error(`Ligne d'en-tête (line = 0) absente de la recherche pour le SO id ${soId}`);
        }
        const itemRows = rows
            .filter((row) => String(row.line) !== '0')
            .sort((a, b) => Number(a.line) - Number(b.line));

        const getItem = createItemLoader();

        // Contrôles et données préalables
        const target = getTargetLocation(header);
        const shippingCountryId = findCountryId(header.cseg_ship_to_cntry.text);
        const lens = findLensItem(soId, header.tranid);
        const mapping = findSubsidiaryMapping(header, shippingCountryId);
        checkLensItem(getItem(lens.id), lens, vendorId, mapping.subsidiary, soId);
        state.supplier = vendorId;

        // En-tête
        const po = createPoHeader({soId, header, vendorId, mapping, shippingCountryId});
        const currencyName = po.getText({fieldId: 'currency'});
        const landedCostTemplateId = findLandedCostTemplate(po, currencyName, shippingCountryId, lens);

        // Lignes
        const rxKitAmount = convertToPoCurrency(getRxKitAmount(soId), SURCHARGE_CURRENCY, po);
        const semiRimlessAmount = convertToPoCurrency(getSemiRimlessAmount(soId), SURCHARGE_CURRENCY, po);
        const lensSurcharge = rxKitAmount + semiRimlessAmount;
        itemRows.forEach((row) => {
            const itemId = row.item.value;
            const price = getVendorPrice(
                getItem(itemId, row['type.item'].value), vendorId, mapping.subsidiary, currencyName
            );
            if (!price) {
                throw new Error(`Missing price on item ${row.item.text} (Id :${itemId}) for supplier id ${vendorId}`
                    + ` and subsidiary id ${mapping.subsidiary} (${currencyName}) when try to create PO from SO id ${soId}`);
            }
            addPoLine(po, row, {price, lensSurcharge, landedCostTemplateId, target});
        });

        state.poId = po.save();
        log.audit('PO créé', {soId, poId: state.poId, rxKitAmount, semiRimlessAmount});

        // Lien retour SO -> PO
        record.submitFields({
            type: record.Type.SALES_ORDER,
            id: soId,
            values: {custbody_nov_rx_original_so: state.poId}
        });

        return search.lookupFields({
            type: record.Type.PURCHASE_ORDER,
            id: state.poId,
            columns: 'tranid'
        }).tranid;
    };

    // L'ordre des champs compte : le PO est en mode dynamique (sourcing vendor > subsidiary > currency...)
    const createPoHeader = ({soId, header, vendorId, mapping, shippingCountryId}) => {
        const po = record.create({type: record.Type.PURCHASE_ORDER, isDynamic: true});
        const set = (fieldId, value) => po.setValue({fieldId, value});

        set('customform', PO_FORM_ID);
        set('supervisorapproval', false);
        set('entity', vendorId);
        set('subsidiary', mapping.subsidiary);
        if (mapping.currency) set('currency', mapping.currency);
        set('trandate', parseDate(header.trandate));
        set('cseg_division', header.cseg_division.value);
        set('location', mapping.location);
        set('cseg_region', header.cseg_region.value);
        set('shippingCountry', shippingCountryId);
        set('custbody_rx_order_number', header.custbody_rx_order_number);
        set('custbody_nov_rx_original_so', soId);
        set('custbody_bb_creation_source', header.custbody_bb_creation_source.value);

        return po;
    };

    const addPoLine = (po, row, {price, lensSurcharge, landedCostTemplateId, target}) => {
        const set = (fieldId, value) => po.setCurrentSublistValue({sublistId: 'item', fieldId, value});
        const rxLabCode = row['custitem_bb_rx_lab_item_code.item'].value;

        po.selectNewLine({sublistId: 'item'});
        set('item', row.item.value);
        set('quantity', row.quantity);
        set('custcolbb_line_linememo', `${row.custbody_rx_order_number} for ${rxLabCode}`);

        if (row['custitem_bb_rx_item_type.item'].value === RX_ITEM_TYPE.LENS) {
            set('custcol_scm_costcat_profile', landedCostTemplateId);
            set('custcol_scm_track_landed_cost', true);
            set('rate', price + lensSurcharge);
        }

        set('targetsubsidiary', target.subsidiary);
        set('targetlocation', target.location);
        po.commitLine({sublistId: 'item'});
    };

    /* ------------------------------------------------------------------ */
    /* Recherches et contrôles                                             */
    /* ------------------------------------------------------------------ */

    const getTargetLocation = (header) => {
        const location = getParam(PARAMS.FORCED_LOCATION) || header.custbody_nov_warehouse_location.value;
        if (!location) {
            throw new Error(`Warehouse location absente sur la transaction ${header.tranid}`);
        }
        // record.load volontaire : la subsidiary d'une location ne remonte pas en lookupFields
        const subsidiary = record.load({type: record.Type.LOCATION, id: location}).getValue({fieldId: 'subsidiary'});
        return {location, subsidiary};
    };

    const findCountryId = (rawCountry) => {
        const country = COUNTRY_ALIASES[rawCountry?.trim().toLowerCase()] || rawCountry;
        const result = country && getLastResult({
            type: 'customrecord_cseg_ship_to_cntry',
            filters: [['name', 'is', country]],
            columns: ['internalid']
        });
        if (!result) {
            throw new Error(`Shipping country introuvable : ${country || '(vide)'}`);
        }
        return result.getValue('internalid');
    };

    const findLensItem = (soId, tranId) => {
        const nameColumn = search.createColumn({name: 'itemid', join: 'item'});
        const result = getLastResult({
            type: search.Type.TRANSACTION,
            filters: [
                ['internalid', 'anyof', soId],
                'AND', ['item.custitem_bb_rx_item_type', 'anyof', RX_ITEM_TYPE.LENS],
                'AND', ['item.type', 'anyof', 'InvtPart']
            ],
            columns: ['item', nameColumn]
        });
        if (!result) {
            throw new Error(`pas de Inventory Item de type Lense pour la transaction ${tranId}`);
        }
        return {id: result.getValue('item'), name: result.getValue(nameColumn)};
    };

    /**
     * Mapping subsidiary SO > subsidiary PO, du plus précis au plus générique :
     * marque + pays, marque seule, pays seul, sans marque ni pays.
     */
    const findSubsidiaryMapping = (header, shippingCountryId) => {
        const subsidiaryId = header.subsidiarynohierarchy.value;
        const brand = header.class.text.split(' : ')[0].trim();
        const score = (result) =>
            (result.getValue(MAPPING.SO_BRAND) ? 2 : 0) + (result.getValue(MAPPING.SO_COUNTRY) ? 1 : 0);

        const best = getResults({
            type: MAPPING.TYPE,
            filters: [
                [MAPPING.SO_SUBSIDIARY, 'is', subsidiaryId],
                'AND', [
                    [MAPPING.SO_COUNTRY, 'anyof', shippingCountryId],
                    'OR', [MAPPING.SO_COUNTRY, 'anyof', '@NONE@']
                ],
                'AND', [
                    [`${MAPPING.SO_BRAND}.name`, 'is', brand],
                    'OR', [MAPPING.SO_BRAND, 'anyof', '@NONE@']
                ]
            ],
            columns: [
                MAPPING.PO_SUBSIDIARY, MAPPING.PO_CURRENCY, MAPPING.PO_LOCATION,
                MAPPING.SO_COUNTRY, MAPPING.SO_BRAND
            ]
        }).reduce((current, result) => (!current || score(result) >= score(current) ? result : current), null);

        const subsidiary = best?.getValue(MAPPING.PO_SUBSIDIARY);
        if (!subsidiary) {
            throw new Error(`pas de mapping valide sur la subsidiary ${subsidiaryId}`
                + ` (marque : ${brand}, pays id : ${shippingCountryId})`);
        }
        return {
            subsidiary,
            currency: best.getValue(MAPPING.PO_CURRENCY),
            location: best.getValue(MAPPING.PO_LOCATION)
        };
    };

    const checkLensItem = (itemRecord, lens, vendorId, subsidiaryId, soId) => {
        if (!itemRecord.getValue({fieldId: 'tracklandedcost'})) {
            throw new Error(`pas de track landed cost sur item lense ${lens.name}`);
        }
        if (findVendorLine(itemRecord, vendorId, subsidiaryId) === -1) {
            throw new Error(`Missing price on item ${lens.name} (Id :${lens.id}) for supplier id ${vendorId}`
                + ` and subsidiary id ${subsidiaryId} when try to create PO from SO id ${soId}`);
        }
    };

    const findLandedCostTemplate = (po, currencyName, shippingCountryId, lens) => {
        const templateColumn = search.createColumn({name: 'internalid', join: 'CUSTRECORD_LCT'});
        const result = getLastResult({
            type: 'customrecord_lct_mapping',
            filters: [
                ['custrecord_mapping_lct_countries', 'anyof', shippingCountryId],
                'AND', ['custrecord_po_currency', 'anyof', po.getValue({fieldId: 'currency'})],
                'AND', ['custrecord_po_division', 'anyof', po.getValue({fieldId: 'cseg_division'})],
                'AND', ['custrecord_po_vendor_deft_ship_ctry', 'anyof', VENDOR_SHIP_COUNTRY_ID]
            ],
            columns: [search.createColumn({name: 'name', sort: search.Sort.ASC}), templateColumn]
        });
        if (!result) {
            throw new Error(`Pas de LCT pour l item : ${lens.name}. shippingCountryId :${shippingCountryId};`
                + ` Currency : ${currencyName}; Division Po :${po.getText({fieldId: 'cseg_division'})}`);
        }
        const templateId = result.getValue(templateColumn);

        // Le template doit aussi être rattaché à l'article
        const isMappedToItem = hasResults({
            type: search.Type.ITEM,
            filters: [
                ['isinactive', 'is', 'F'],
                'AND', ['internalid', 'anyof', lens.id],
                'AND', ['custrecord_scm_lc_mapping_item.custrecord_scm_lc_mapping_profile', 'anyof', templateId]
            ],
            columns: ['internalid']
        });
        if (!isMappedToItem) {
            throw new Error(`pas de LCT mapping ${lens.name} ${result.getValue('name')}`);
        }
        return templateId;
    };

    // Suppléments ajoutés au prix de chaque verre selon la monture du SO (cumulables)
    const getRxKitAmount = (soId) =>
        getFrameSurcharge(soId, ['item.custitem_bb_rx_kit_code', 'anyof', RX_KIT_CODE_YES], PARAMS.RX_KIT_AMOUNT);

    const getSemiRimlessAmount = (soId) =>
        getFrameSurcharge(soId, ['item.custitem_bb_izy_subtype', 'anyof', IZY_SUBTYPE_SEMI_RIMLESS], PARAMS.SEMI_RIMLESS_AMOUNT);

    // Conversion dans la devise du PO, au taux NetSuite de la date du PO, arrondie à 2 décimales
    const convertToPoCurrency = (amount, source, po) => {
        if (!amount) return 0;

        const target = po.getValue({fieldId: 'currency'});
        const rate = Number(currency.exchangeRate({source, target, date: po.getValue({fieldId: 'trandate'})}));
        if (!(rate > 0)) {
            throw new Error(`Taux de change introuvable de ${source} vers ${po.getText({fieldId: 'currency'})}`);
        }
        return Math.round(amount * rate * 100) / 100;
    };

    // Montant du paramètre si une monture du SO répond au critère, 0 sinon
    const getFrameSurcharge = (soId, frameFilter, amountParam) => {
        const hasMatchingFrame = hasResults({
            type: search.Type.TRANSACTION,
            filters: [
                ['internalid', 'anyof', soId],
                'AND', ['item.custitem_bb_rx_item_type', 'anyof', RX_ITEM_TYPE.FRAME],
                'AND', ['item.type', 'anyof', 'InvtPart'],
                'AND', frameFilter
            ],
            columns: ['item']
        });
        if (!hasMatchingFrame) return 0;

        // Un paramètre vide bloque le SO plutôt que de créer un PO sous-évalué (saisir 0 si aucun surcoût)
        const rawAmount = getParam(amountParam);
        const amount = Number(rawAmount);
        if (rawAmount === null || rawAmount === '' || Number.isNaN(amount)) {
            throw new Error(`Montant vide ou invalide dans le paramètre ${amountParam} : ${rawAmount ?? ''}`);
        }
        return amount;
    };

    /* ------------------------------------------------------------------ */
    /* Articles                                                            */
    /* ------------------------------------------------------------------ */

    // Un même article (verre droit / gauche) n'est chargé qu'une fois par SO
    const createItemLoader = () => {
        const cache = {};
        return (id, itemType) => {
            if (!cache[id]) {
                cache[id] = record.load({
                    type: itemType === 'NonInvtPart' ? record.Type.NON_INVENTORY_ITEM : record.Type.INVENTORY_ITEM,
                    id,
                    isDynamic: true
                });
            }
            return cache[id];
        };
    };

    // Dernière ligne "itemvendor" correspondant au couple fournisseur / subsidiary, -1 si aucune
    const findVendorLine = (itemRecord, vendorId, subsidiaryId) => {
        const get = (fieldId, line) => itemRecord.getSublistValue({sublistId: 'itemvendor', fieldId, line});
        for (let line = itemRecord.getLineCount({sublistId: 'itemvendor'}) - 1; line >= 0; line--) {
            if (String(get('vendor', line)) === vendorId && Number(get('subsidiary', line)) === Number(subsidiaryId)) {
                return line;
            }
        }
        return -1;
    };

    // "vendorprices" contient les prix par devise, sous la forme "devise: prix|devise: prix"
    const getVendorPrice = (itemRecord, vendorId, subsidiaryId, currencyName) => {
        const line = findVendorLine(itemRecord, vendorId, subsidiaryId);
        if (line === -1) return null;

        const prices = itemRecord.getSublistValue({sublistId: 'itemvendor', fieldId: 'vendorprices', line}) || '';
        const entry = prices.split('|').find((price) => price.trim().startsWith(currencyName));
        return parseFloat(entry?.split(':')[1]);
    };

    /* ------------------------------------------------------------------ */
    /* Journal de traitement                                               */
    /* ------------------------------------------------------------------ */

    const saveProcessLog = (soId, status, message, supplier) => {
        const values = {
            [PROCESS_LOG.STATUS]: status,
            [PROCESS_LOG.MESSAGE]: message,
            [PROCESS_LOG.DATE]: new Date()
        };
        if (supplier) values[PROCESS_LOG.VENDOR] = supplier;

        const existing = getResults({
            type: PROCESS_LOG.TYPE,
            filters: [[`${PROCESS_LOG.SO}.internalid`, 'anyof', soId]],
            columns: ['internalid']
        });

        if (existing.length) {
            existing.forEach((result) => record.submitFields({
                type: PROCESS_LOG.TYPE,
                id: result.getValue('internalid'),
                values
            }));
            return;
        }

        const processLog = record.create({type: PROCESS_LOG.TYPE, isDynamic: true});
        processLog.setValue({fieldId: PROCESS_LOG.SO, value: soId});
        Object.entries(values).forEach(([fieldId, value]) => processLog.setValue({fieldId, value}));
        processLog.save();
    };

    /* ------------------------------------------------------------------ */
    /* Utilitaires                                                         */
    /* ------------------------------------------------------------------ */

    const getParam = (name) => runtime.getCurrentScript().getParameter({name});

    const getResults = (options) => search.create(options).run().getRange({start: 0, end: 1000});

    const getLastResult = (options) => getResults(options).pop();

    const hasResults = (options) => search.create(options).runPaged().count > 0;

    // Date du SO au format JJ/MM/AAAA
    const parseDate = (text) => {
        const [day, month, year] = text.split('/').map(Number);
        if (!day || !month || month > 12 || !year) {
            throw new Error(`Date de SO invalide (JJ/MM/AAAA attendu) : ${text}`);
        }
        return new Date(year, month - 1, day);
    };

    const getErrorMessage = (e) => (e.name && e.name !== 'Error' ? `${e.name}: ${e.message}` : e.message || String(e));

    return {getInputData, map, reduce, summarize};
});
