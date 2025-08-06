/**
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 * @NModuleScope SameAccount
 * @description グループ化キー集約パターンに基づき、支払請求書から請求書を作成します。
 * reduce処理を並列化して高速処理を実現し、summarizeステージで最終的なエラーチェックと記録を行います。
 */
define(['N/record', 'N/log', 'N/runtime', 'N/currency', 'N/search', 'N/format'], (record, log, runtime, currency, search, format) => {

  const ERROR_KEY_PREFIX = 'ERROR_';
  const SUCCESS_KEY_PREFIX = 'SUCCESS_';
  // mapステージでヘッダー情報をキャッシュするための変数
  const headerDataCache = {};
  const customerCurrencyCache = {};

  /**
   * ? getInputData ステージ: 処理対象のデータを取得します。
   *
   * @param {Object} context
   * @returns {search.Search}
   */
  const getInputData = (context) => {
    const script = runtime.getCurrentScript();
    const vendorBillId = script.getParameter({ name: 'custscript_mr_vendor_bill_id' });

    if (!vendorBillId) {
      log.error('入力データエラー', 'スクリプトパラメータに支払請求書ID (custscript_mr_vendor_bill_id) が見つかりません。');
      // 空の検索を返してスクリプトを正常に終了させます
      return search.create({
        type: 'vendorbill',
        filters: [['internalid', 'is', '-1']]
      });
    }
    log.debug('getInputData 開始', `処理対象の支払請求書ID: ${vendorBillId}`);

    // 支払請求書のヘッダーと明細情報を一度に取得します
    const billSearch = search.create({
      type: record.Type.VENDOR_BILL,
      filters: [
        ['internalid', 'is', vendorBillId], 'AND',
        ['mainline', 'is', 'F'], 'AND',
        ['taxline', 'is', 'F']
      ],
      columns: [
        // ヘッダーフィールド
        'trandate', //日付
        'tranid', //ドキュメント番号
        search.createColumn({ name: 'internalid', join: 'vendor' }), // 仕入先
        'currency', // 通貨
        'exchangerate', // 為替レート
        'custbody_sw_month', //摘要月
        'custbody_sw_req_no', //Req No
        'custbody_sw_req_no_seq', //Req No(枝番)
        'custbody_sw_equipment', //設備名
        'custbody_sw_maker', //メーカー
        'custbody_sw_delivery_date', //納入日
        'custbody_sw_del_port', //納入港
        'custbody_sw_del_port_name', //日本語名
        'custbody_sw_del_port_name_en', //英語名
        'subsidiary', //子会社
        'custbody_sw_employee', //担当者
        'location', //場所
        // 'custbody_sw_usd_rate', //USD換算レート
        'custbody_sw_hire_start', //HIRE(START)
        'custbody_sw_hire_end', //HIRE(END)
        'custbody_sw_offhire_start', //OFF HIRE(START)
        'custbody_sw_offhire_end', //OFF HIRE(END)      
        // 明細フィールド
        search.createColumn({ name: 'line' }),
        'item',
        'quantity',
        'custcol_sw_grossamt',
        // search.createColumn({ name: 'formulanumeric', formula: '{amount} - {taxamount}', label: 'grossamount' }),
        'custcol_sw_customer',
        'custcol_sw_journalization_book_ship',
        'custcol_sw_iv_currency',
        'custcol_sw_deposit',
        'custcol_sw_charterer',
        'custcol_sw_lumpsum',
        'custcol_sw_invoice',
        'custcol_sw_iv_rate',
        'custcol_sw_usd_rate',
        'custcol_sw_ship_status',
        'custcol_sw_pdf_item',
        'custcol_sw_memo',
        'custcol_sw_specification',
        'custcol_sw_hire_type',
        'custcol_sw_calc_source',
        'custcol_sw_prorate',
        'custcol_sw_days',
        'custcol_sw_percent',
        'custcol_sw_unit',
        'department',    //
        'custcol_sw_ship_cost',
        'custcol_sw_fund',
      ]
    });
    return billSearch;
  };


  /**
   * ? map ステージ: 各明細行を検証し、正常な行はグループ化キーで、エラー行はエラー専用キーで出力します。
   *
   * @param {Object} context
   */
  const map = (context) => {
    try {
      const searchResult = JSON.parse(context.value);
      log.debug('map 開始 searchResult', searchResult);
      const values = searchResult.values;
      const vendorBillId = searchResult.id;
      const line = values.line;
      // ヘッダー情報をキャッシュから取得、または新規に取得
      if (!headerDataCache[vendorBillId]) {
        const headerFields = search.lookupFields({
          type: record.Type.VENDOR_BILL,
          id: vendorBillId,
          columns: ['department']
        });
        headerDataCache[vendorBillId] = {
          department: headerFields.department?.[0]?.value || null,  //部門
        };
      }

      // ランプサム、請求書作成済みの明細は処理対象外とする
      if (values.custcol_sw_lumpsum === 'T' || values.custcol_sw_invoice?.value || !values.quantity) {
        log.debug({
          title: 'Map スキップ',
          details: `行 ${line} は処理対象外です。ランプサム: ${values.custcol_sw_lumpsum === 'T'}, 請求書: ${!!values.custcol_sw_invoice} , 数量: ${values.quantity}`
        });
        return; // 対象外の行はスキップ
      }

      //グループ化項目
      const customerId = values.custcol_sw_customer?.value; //顧客
      const ship = values.custcol_sw_journalization_book_ship?.value;  //船
      const invCurrency = values.custcol_sw_iv_currency?.value; //売上通貨
      const invCurrencyText = values.custcol_sw_iv_currency?.text; //通貨コード
      const deposit = values.custcol_sw_deposit?.value;  //預り金
      const charterer = values.custcol_sw_charterer === 'T' //用船者費用 (T/F) 
      const invoiceProcessingType = deposit ? '1' : (charterer ? '3' : '2');  //請求書処理タイプ
      const entity = values['internalid.vendor']?.value;  //仕入先

      // --- 検証処理 ---
      let errorMessage = '';
      if (!values.item?.value) errorMessage += 'アイテムが空白です。';
      if (!customerId) errorMessage += ' 顧客が空白です。';
      if (!invCurrency) errorMessage += ' 売上通貨が空白です。';
      if (!values.custcol_sw_iv_rate) errorMessage += ' 販売単価が空白です。';
      if (!values.custcol_sw_usd_rate) errorMessage += ' USDレートが空白です。';

      if (customerId && invCurrency) {
        if (!customerCurrencyCache[customerId]) {
          customerCurrencyCache[customerId] = getCustomerCurrencies(customerId);
        }
        if (!customerCurrencyCache[customerId].includes(invCurrency)) {
          errorMessage += ` 売上通貨(${invCurrencyText})は顧客に登録されていません。`;
        }
      }

      // --- 出力処理 ---
      if (errorMessage) {
        // エラーがあった場合、エラー専用キーでsummarizeステージに直接情報を渡す
        log.error('Map 検証エラー', `支払請求書ID: ${vendorBillId}, 行: ${line}, エラー:${errorMessage}`);
        context.write({
          key: ERROR_KEY_PREFIX + vendorBillId,
          value: JSON.stringify({ type: 'VALIDATION', line: line, error: errorMessage.trim() })
        });
      } else {
        // 正常な場合、グループ化キーでreduceステージに情報を渡す
        const groupKey = `${customerId}_${ship}_${invCurrency}_${deposit}_${invoiceProcessingType}`;

        const mapValue = {
          vendorBillId: vendorBillId, // summarizeで元伝票を特定するために必要
          keyFields: {
            customerId: customerId,
            ship: ship,
            currency: invCurrency,
            deposit: deposit,
            processingType: invoiceProcessingType
          },
          headerFields: {
            tranid: values.tranid,
            trandate: values.trandate,
            entity: entity,
            subsidiary: values.subsidiary?.value,
            currency: values.currency,
            exchangerate: values.exchangerate,
            custbody_sw_month: values.custbody_sw_month,
            custbody_sw_req_no: values.custbody_sw_req_no,
            custbody_sw_req_no_seq: values.custbody_sw_req_no_seq,
            custbody_sw_equipment: values.custbody_sw_equipment,
            custbody_sw_maker: values.custbody_sw_maker,
            custbody_sw_delivery_date: values.custbody_sw_delivery_date,
            custbody_sw_del_port: values.custbody_sw_del_port?.value,
            custbody_sw_del_port_name: values.custbody_sw_del_port_name,
            custbody_sw_del_port_name_en: values.custbody_sw_del_port_name_en,
            custbody_sw_employee: values.custbody_sw_employee?.value,
            department: headerDataCache[vendorBillId].department,
            location: values.location?.value,
            // custbody_sw_usd_rate: values.custbody_sw_usd_rate,
            custbody_sw_hire_start: values.custbody_sw_hire_start,
            custbody_sw_hire_end: values.custbody_sw_hire_end,
            custbody_sw_offhire_start: values.custbody_sw_offhire_start,
            custbody_sw_offhire_end: values.custbody_sw_offhire_end
          },
          lineFields: {
            originalLine: line,
            item: values.item?.value,
            quantity: values.quantity,
            grossamount: values.custcol_sw_grossamt,
            custcol_sw_iv_rate: values.custcol_sw_iv_rate,
            custcol_sw_usd_rate: values.custcol_sw_usd_rate,
            custcol_sw_ship_status: values.custcol_sw_ship_status?.value,
            custcol_sw_pdf_item: values.custcol_sw_pdf_item,
            custcol_sw_memo: values.custcol_sw_memo,
            custcol_sw_specification: values.custcol_sw_specification,
            custcol_sw_hire_type: values.custcol_sw_hire_type,
            custcol_sw_calc_source: values.custcol_sw_calc_source,
            custcol_sw_prorate: values.custcol_sw_prorate,
            custcol_sw_days: values.custcol_sw_days,
            custcol_sw_percent: values.custcol_sw_percent,
            custcol_sw_unit: values.custcol_sw_unit?.value,
            department: values.department?.value,
            custcol_sw_ship_cost: values.custcol_sw_ship_cost?.value,
            custcol_sw_fund: values.custcol_sw_fund?.value,
            custcol_sw_charterer: charterer,
          }
        };

        // 必要なデータをmapValueに格納 
        context.write({
          key: groupKey,
          value: JSON.stringify(mapValue)
        });
      }
      // ガバナンス消費を確認
      // log.debug('Mapステージ 終了', `ガバナンス残り: ${runtime.getCurrentScript().getRemainingUsage()}`);
    } catch (e) {
      log.error('Mapステージ エラー', `予期せぬエラー: ${e.message}, コンテキスト: ${context.value}`);
    }
  };

  /**
   * 顧客通貨取得ヘルパー関数
   * @param {string} customerId
   * @returns {Array<string>}
   */
  const getCustomerCurrencies = (customerId) => {
    try {
      const customerRecord = record.load({ type: record.Type.CUSTOMER, id: customerId });
      const currencyCount = customerRecord.getLineCount({ sublistId: 'currency' });
      const currencies = [];
      if (currencyCount > 0) {
        for (let i = 0; i < currencyCount; i++) {
          currencies.push(customerRecord.getSublistValue({ sublistId: 'currency', fieldId: 'currency', line: i }));
        }
      } else {
        currencies.push(customerRecord.getValue('currency'));
      }
      return currencies.filter(c => c);
    } catch (e) {
      log.error('getCustomerCurrencies エラー', `顧客ID ${customerId} の通貨取得に失敗: ${e.message}`);
      throw e;
    }
  };


  /**
   * ? reduce ステージ: グループごとに請求書を1件作成し、結果をsummarizeステージに渡します。
   *
   * @param {Object} context
   */
  const reduce = (context) => {
    const groupKey = context.key;

    // mapステージで検出されたエラーは、このreduceタスクでは処理せず、summarizeステージに情報を引き渡す。
    if (groupKey.startsWith(ERROR_KEY_PREFIX)) {
      log.debug('Reduce スキップ', `エラーキーのため処理をスキップ: ${groupKey}`);
      context.values.forEach(errorValue => {
        context.write({
          key: groupKey,
          value: errorValue
        });
      });
      return; // このreduceタスクの処理はここで終了
    }

    try {
      const groupValues = context.values.map(JSON.parse);
      // log.debug('Reduce 開始 groupValues', groupValues);
      const firstLineData = groupValues[0];
      const vendorBillId = firstLineData.vendorBillId;

      const invoiceId = createInvoiceForGroup(groupKey, groupValues);

      if (invoiceId) {
        // 成功した場合、成功専用キーでsummarizeステージに情報を渡す
        const successData = {
          invoiceId: invoiceId,
          lines: groupValues.map(v => v.lineFields.originalLine),
          tranid: firstLineData.headerFields.tranid
        };
        context.write({
          key: SUCCESS_KEY_PREFIX + vendorBillId,
          value: JSON.stringify(successData)
        });
      }
      // ガバナンス消費を確認
      // log.debug('Reduceステージ 終了', `ガバナンス残り: ${runtime.getCurrentScript().getRemainingUsage()}`);

    } catch (e) {
      log.error('Reduce エラー', `グループキー ${groupKey} の処理中にエラー: ${e.message} \n スタック: ${e.stack}`);
      // reduceでエラーが起きた場合も、その情報をsummarizeに渡す
      const vendorBillId = context.values[0] ? JSON.parse(context.values[0]).vendorBillId : 'UNKNOWN';
      context.write({
        key: ERROR_KEY_PREFIX + vendorBillId,
        value: JSON.stringify({ type: 'SYSTEM', line: 'N/A', error: `Reduceステージでエラー: ${e.message}` })
      });
    }
  };

  /**
   * グループごとに請求書を作成する関数
   * @param {string} groupKey
   * @param {Array<Object>} groupValues
   * @returns {string|null}
   */
  function createInvoiceForGroup(groupKey, groupValues) {
    const firstLineData = groupValues[0];
    const headerInfo = firstLineData.headerFields;
    const keyInfo = firstLineData.keyFields;
    const lineInfoForHeader = firstLineData.lineFields;
    const vendorBillId = firstLineData.vendorBillId;

    const subCurrencyId = getSubsidiaryCurrency(headerInfo.subsidiary);
    const usdCurrencyId = getUsdCurrencyId();

    const newInvoice = record.create({ type: record.Type.INVOICE, isDynamic: false });

    // keyFields からヘッダー情報を設定
    newInvoice.setValue({ fieldId: 'entity', value: keyInfo.customerId });
    newInvoice.setValue({ fieldId: 'custbody_sw_ship', value: keyInfo.ship });
    newInvoice.setValue({ fieldId: 'currency', value: keyInfo.currency });
    newInvoice.setValue({ fieldId: 'custbody_sw_iv_proc_type', value: keyInfo.processingType });

    // 元伝票のヘッダー情報をコピー
    Object.keys(headerInfo).forEach(fieldId => {
      // 既に設定済みのフィールドはスキップ
      if (fieldId === 'entity' || fieldId === 'currency' || fieldId === 'exchangerate') {
        return;
      }
      const value = headerInfo[fieldId];
      if (value === null || value === undefined || value === '') {
        return; // 空の値はスキップ
      }

      // 日付フィールドを変換して設定
      const dateFields = ['trandate', 'custbody_sw_delivery_date'];
      const dateTimeFields = ['custbody_sw_hire_start', 'custbody_sw_hire_end', 'custbody_sw_offhire_start', 'custbody_sw_offhire_end'];
      if (dateFields.includes(fieldId)) {
        try {
          // 文字列をDateオブジェクトに変換してから設定
          newInvoice.setValue({ fieldId: fieldId, value: new Date(value) });
        } catch (e) {
          log.error('日付変換エラー', `フィールド '${fieldId}' の値 '${value}' を日付に変換できませんでした。`);
        }
      } else if (dateTimeFields.includes(fieldId)) {
        try {
          // 日付/時刻文字列をDateオブジェクトに変換
          const userTimezone = runtime.getCurrentUser().getPreference({ name: 'timezone' });
          parsedValue = format.parse({ value: value, type: format.Type.DATETIMETZ, timezone: userTimezone });
          newInvoice.setValue({ fieldId: fieldId, value: parsedValue });
        } catch (e) {
          log.error('日付/時刻変換エラー', `フィールド '${fieldId}' の値 '${value}' を日付/時刻に変換できませんでした。`);
        }
      } else {
        const finalValue = (typeof value === 'object' && value.hasOwnProperty('value')) ? value.value : value;
        newInvoice.setValue({ fieldId, value: finalValue });
      }
    });

    newInvoice.setValue({ fieldId: 'custbody_bi_vender', value: headerInfo.entity });
    newInvoice.setValue({ fieldId: 'custbody_sw_bi_currency', value: headerInfo.currency?.value });
    newInvoice.setValue({ fieldId: 'custbody_sw_pair_vb', value: vendorBillId });
    newInvoice.setValue({ fieldId: 'custbody_sw_ship_status', value: lineInfoForHeader.custcol_sw_ship_status });
    // Exchange Rate（Bill to Invoice）を計算
    const biToIvRate = getBiToIvRate(headerInfo.currency?.value, keyInfo.currency, headerInfo.exchangerate, subCurrencyId);
    log.debug('Reduce Exchange Rate', `Exchange Rate:${biToIvRate} 仕入通貨:${headerInfo.currency?.value} 売上通貨:${keyInfo.currency} 為替レート:${headerInfo.exchangerate} 基本通貨:${subCurrencyId}`);
    newInvoice.setValue({ fieldId: 'custbody_sw_bi_to_iv_rate', value: biToIvRate });

    // USDレートを計算
    const salesToUsdRate = getSalesToUsdRate(keyInfo.currency, usdCurrencyId, subCurrencyId);
    newInvoice.setValue({ fieldId: 'custbody_sw_usd_rate', value: salesToUsdRate });

    // 各明細行をループして設定 
    groupValues.forEach((lineValue, index) => {
      const lineData = lineValue.lineFields;
      // 基本項目
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'item', line: index, value: lineData.item });
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'quantity', line: index, value: lineData.quantity });
      // 価格関連
      const unitPrice = calculateUnitPrice(lineData, keyInfo.currency, headerInfo.exchangerate, biToIvRate, subCurrencyId, usdCurrencyId);
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'rate', line: index, value: unitPrice });
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'price', line: index, value: -1 });
      // その他項目
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_journalization_book_ship', line: index, value: keyInfo.ship });  //船
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_lumpsum', line: index, value: false });  //ランプサム(false固定)
      setSublistValues(newInvoice, lineData, index);
      // パーセントの特別処理
      if (lineData.custcol_sw_percent) {
        let value = lineData.custcol_sw_percent;
        if (typeof value === 'string' && value.includes('%')) {
          const numericValue = parseFloat(value);
          if (!isNaN(numericValue)) {
            newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_percent', line: index, value: numericValue });
          } else {
            log.error('パーセント値変換エラー', `値 '${lineData.custcol_sw_percent}' を数値に変換できませんでした。`);
          }
        } else {
          newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_percent', line: index, value: value });
        }
      }
      // 元伝票へのリンク
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_trn_no', line: index, value: headerInfo.tranid });
      newInvoice.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_trn_no_detail', line: index, value: lineData.originalLine });
    });

    const invoiceId = newInvoice.save({ ignoreMandatoryFields: true });
    log.audit('Reduce - 請求書作成成功', `請求書ID: ${invoiceId} を作成。グループ: ${groupKey}`);
    return invoiceId;
  }

  // --- ヘルパー関数群 ---
  let subsidiaryCurrencyCache = {};
  const getSubsidiaryCurrency = (subsidiaryId) => {
    if (subsidiaryCurrencyCache[subsidiaryId]) return subsidiaryCurrencyCache[subsidiaryId];
    try {
      const subCurrency = search.lookupFields({ type: 'subsidiary', id: subsidiaryId, columns: ['currency'] }).currency?.[0]?.value;
      if (subCurrency) {
        subsidiaryCurrencyCache[subsidiaryId] = subCurrency;
      }
      return subCurrency;
    } catch (e) { log.error('getSubsidiaryCurrency エラー', e.message); throw e; }
  };

  let usdCurrencyIdCache = null;
  const getUsdCurrencyId = () => {
    if (usdCurrencyIdCache) return usdCurrencyIdCache;
    try {
      const res = search.create({ type: search.Type.CURRENCY, filters: [['symbol', 'is', 'USD']], columns: ['internalid'] }).run().getRange({ start: 0, end: 1 });
      if (res.length > 0) {
        usdCurrencyIdCache = res[0].id;
        return usdCurrencyIdCache;
      }
      throw new Error('USD通貨が見つかりませんでした。');
    } catch (e) { log.error('getUsdCurrencyId エラー', e.message); throw e; }
  };

  // 請求書ボディ用の為替レートを計算
  const getBiToIvRate = (billCurrency, invoiceCurrency, biExchangerate, subCurrencyId) => {
    if (billCurrency === invoiceCurrency) {
      return 1;
    }
    try {
      const invRate = currency.exchangeRate({ source: invoiceCurrency, target: subCurrencyId, date: new Date() });
      return (parseFloat(biExchangerate) / invRate).toFixed(6);
    } catch (e) {
      log.error('為替レート計算エラー', `通貨 ${billCurrency} から ${invoiceCurrency} への変換に失敗しました。デフォルト値1を使用します。詳細: ${e.message}`);
      throw e;
    }
  };

  // 明細行の最終的な単価を計算
  const calculateUnitPrice = (lineData, invoiceCurrency, biExchangerate, biToIvRate, subCurrencyId, usdCurrencyId) => {
    const unitRate = parseFloat(lineData.custcol_sw_iv_rate || 0);
    const usdRate = parseFloat(lineData.custcol_sw_usd_rate || 0);
    let finalUnitPrice = 0;

    if (invoiceCurrency === usdCurrencyId) { // 売上通貨がUSD
      finalUnitPrice = unitRate * usdRate;
    } else if (invoiceCurrency === subCurrencyId) { // 売上通貨が基準通貨
      finalUnitPrice = unitRate * parseFloat(biExchangerate || 1);
    } else { //上記以外の通貨
      finalUnitPrice = unitRate * parseFloat(biToIvRate || 1);
    }
    log.debug('Reduce unitPrice', `unitPrice:${finalUnitPrice} 販売単価:${unitRate} USD通貨:${usdCurrencyId} USDレート:${usdRate}`);
    return finalUnitPrice.toFixed(2);
  };

  // 売上通貨からUSDへの為替レートを計算
  const getSalesToUsdRate = (salesCurrency, usdCurrencyId, subCurrencyId) => {
    if (salesCurrency == usdCurrencyId) {
      return 1;
    }
    try {
      const curToSub = currency.exchangeRate({
        source: salesCurrency,
        target: subCurrencyId,
        date: new Date()
      });
      const usdToSub = currency.exchangeRate({
        source: usdCurrencyId,
        target: subCurrencyId,
        date: new Date()
      });
      return (curToSub / usdToSub).toFixed(6);

    } catch (e) {
      log.error('USD為替レート計算エラー', `売上通貨 ${salesCurrency} から USD への変換に失敗しました。`);
      throw e;
    }
  };

  const setSublistValues = (invoiceRecord, lineData, index) => {
    const fields = {
      'custcol_sw_pdf_item': lineData.custcol_sw_pdf_item,
      'custcol_sw_memo': lineData.custcol_sw_memo,
      'custcol_sw_specification': lineData.custcol_sw_specification,
      'custcol_sw_hire_type': lineData.custcol_sw_hire_type,
      'custcol_sw_calc_source': lineData.custcol_sw_calc_source,
      'custcol_sw_prorate': lineData.custcol_sw_prorate,
      'custcol_sw_days': lineData.custcol_sw_days,
      'custcol_sw_percent': lineData.custcol_sw_percent,
      'custcol_sw_unit': lineData.custcol_sw_unit,
      'department': lineData.department,
      'custcol_sw_usd_rate': lineData.custcol_sw_usd_rate,
      'custcol_sw_ship_status': lineData.custcol_sw_ship_status,
      'custcol_sw_ship_cost': lineData.custcol_sw_ship_cost,
      'custcol_sw_fund': lineData.custcol_sw_fund,
      'custcol_sw_charterer': lineData.custcol_sw_charterer,
      'custcol_sw_iv_rate': lineData.custcol_sw_iv_rate,
      'custcol_sw_bill_total': lineData.grossamount,
      'custcol_sw_deposit': lineData.custcol_sw_deposit
    };
    for (const fieldId in fields) {
      const value = fields[fieldId];
      if (value !== undefined && value !== null && value !== '') {
        invoiceRecord.setSublistValue({ sublistId: 'item', fieldId: fieldId, line: index, value: value });
      }
    }
  };

  /**
   * ? summarize ステージ: 全ての処理結果を集計し、支払請求書を一度だけ更新します。
   *
   * @param {Object} summary
   */
  const summarize = (summary) => {
    const script = runtime.getCurrentScript();
    const vendorBillId = script.getParameter({ name: 'custscript_mr_vendor_bill_id' });

    let hasSystemError = false; // reduce, summarize, または予期せぬエラー
    let hasValidationError = false; // mapステージでの検証エラーのみ
    const errorList = [];
    const successList = [];
    let processedLineCount = 0;

    // 1. 予期せぬシステムエラーをチェック
    if (summary.mapSummary.errors.size > 0 || summary.reduceSummary.errors.size > 0) {
      hasSystemError = true;
    }
    summary.mapSummary.errors.iterator().each((key, error) => {
      log.error('Mapステージ予期せぬエラー', `キー: ${key}, エラー: ${error}`);
      errorList.push({ line: 'N/A', error: `Mapステージで予期せぬエラー: ${error}` });
      return true;
    });
    summary.reduceSummary.errors.iterator().each((key, error) => {
      log.error('Reduceステージ予期せぬエラー', `キー: ${key}, エラー: ${error}`);
      errorList.push({ line: 'N/A', error: `Reduceステージで予期せぬエラー: ${error}` });
      return true;
    });

    // 2. map/reduceから能動的に出力されたエラー/成功結果を収集
    summary.output.iterator().each((key, value) => {
      if (key.startsWith(ERROR_KEY_PREFIX)) {
        const errorData = JSON.parse(value);
        if (errorData.type === 'SYSTEM') {
          hasSystemError = true;
        } else {
          hasValidationError = true;
        }
        errorList.push(errorData);
      } else if (key.startsWith(SUCCESS_KEY_PREFIX)) {
        const successData = JSON.parse(value);
        successList.push(successData);
        processedLineCount += successData.lines.length;
      }
      return true;
    });

    if (vendorBillId) {
      try {
        // 3. 処理漏れをシステムエラーとして検知
        const totalInputLines = summary.inputSummary.count;
        const validationErrorCount = errorList.filter(e => e.type === 'VALIDATION').length;
        const accountedForLines = processedLineCount + validationErrorCount;

        if (totalInputLines > accountedForLines) {
          hasSystemError = true;
          const message = `入力${totalInputLines}行に対し、処理${accountedForLines}行しか記録されていません。`;
          errorList.push({ line: 'N/A', error: message });
          log.error('Summarize - 行数不一致エラー', message);
        }

        log.audit('Summarize - 更新開始', `支払請求書ID: ${vendorBillId} を更新します。成功グループ: ${successList.length}件, エラー行: ${errorList.length}件`);

        // 支払請求書を一度だけロードして更新
        const vbRecord = record.load({ type: record.Type.VENDOR_BILL, id: vendorBillId });

        // 成功した行を更新
        successList.forEach(s => {
          s.lines.forEach(lineNum => {
            const lineIndex = vbRecord.findSublistLineWithValue({ sublistId: 'item', fieldId: 'line', value: lineNum });
            if (lineIndex > -1) {
              vbRecord.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_invoice', line: lineIndex, value: s.invoiceId });
              vbRecord.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_create_invoice_error', line: lineIndex, value: '' });
              // 支払請求書にも取引管理Noを設定
              vbRecord.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_trn_no', line: lineIndex, value: s.tranid });
              vbRecord.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_trn_no_detail', line: lineIndex, value: lineNum });
            }
          });
        });

        // エラーがあった行を更新
        errorList.forEach(e => {
          if (e.line !== 'N/A') {
            const lineIndex = vbRecord.findSublistLineWithValue({ sublistId: 'item', fieldId: 'line', value: e.line });
            if (lineIndex > -1) {
              vbRecord.setSublistValue({ sublistId: 'item', fieldId: 'custcol_sw_create_invoice_error', line: lineIndex, value: e.error.substring(0, 300) });
            }
          }
        });

        // ヘッダーのステータスを設定
        let finalStatus = 2; // 2: 作成済 (デフォルト)
        if (hasSystemError) {
          finalStatus = 4; // 4: システムエラー
        } else if (hasValidationError) {
          finalStatus = 3; // 3: 検証エラー
        }
        vbRecord.setValue({ fieldId: 'custbody_sw_create_invoice_status', value: finalStatus });

        // 実行中フラグをリセット
        vbRecord.setValue({ fieldId: 'custbody_sw_running_create_invoice', value: false });

        vbRecord.save({ ignoreMandatoryFields: true });
        log.audit('Summarize - 更新完了', `支払請求書ID: ${vendorBillId} の更新が完了しました。`);

      } catch (e) {
        log.error('Summarize - 最終更新失敗', `支払請求書ID ${vendorBillId} の最終更新に失敗: ${e.message}`);
      }
    }
    log.audit('Map/Reduceスクリプト 完了', `総ガバナンス使用量: ${summary.usage}`);
  };


  return {
    getInputData: getInputData,
    map: map,
    reduce: reduce,
    summarize: summarize
  };
});