/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
 */
define(['N/url', 'N/log', 'N/record'], (url, log, record) => {
  /**
   * beforeLoadイベント
   * @param {Object} context - スクリプト実行コンテキスト
   */
  const beforeLoad = (context) => {
    const rec = context.newRecord;
    const form = context.form;

    // --- ★★★ コピーモードの場合：フィールドを初期化 ★★★ ---
    if (context.type === context.UserEventType.COPY) {
      log.debug('実行モード: COPY', 'フィールド初期化処理を開始します。');
      try {
        // 1. ボディフィールドの初期化
        rec.setValue({
          fieldId: 'custbody_sw_create_invoice_status',
          value: '1' // 「1:未作成」
        });

        // 2. アイテム明細フィールドの初期化
        const sublistId = 'item';
        const lineCount = rec.getLineCount({ sublistId: sublistId });

        for (let i = 0; i < lineCount; i++) {
          // 関連フィールドの値をnull（空）に設定
          rec.setSublistValue({ sublistId: sublistId, fieldId: 'custcol_sw_invoice', line: i, value: null });
          rec.setSublistValue({ sublistId: sublistId, fieldId: 'custcol_sw_trn_no', line: i, value: null });
          rec.setSublistValue({ sublistId: sublistId, fieldId: 'custcol_sw_trn_no_detail', line: i, value: null });
        }
        log.audit('フィールド初期化完了', `支払請求書(ID: ${rec.id})のコピー時にフィールドを初期化しました。`);

      } catch (e) {
        log.error('コピー時のフィールド初期化エラー', e.message);
      }
    }
    // --- ★★★ 表示モードの場合：ボタンを追加 ★★★ ---
    else if (context.type === context.UserEventType.VIEW) {
      log.debug('実行モード: VIEW', 'ボタン追加処理を開始します。');

      // クライアントスクリプトをフォームに紐付け
      form.clientScriptModulePath = './CL_39_Create_Invoice.js';

      const vendTrnId = rec.id;
      const vendTrnType = rec.type;

      // --- ボディフィールド「請求書作成ステータス」のチェック ---
      const invoiceStatus = rec.getValue({ fieldId: 'custbody_sw_create_invoice_status' });
      const isInvoiceAlreadyCreated = (invoiceStatus === '2');
      // 「CreateI Invoice実行中」のチェック
      const isMrProcessRunning = rec.getValue({ fieldId: 'custbody_sw_running_create_invoice' });

      // Suitelet の URL を生成
      // このSuiteletはMap/Reduceスクリプトをトリガーする役割です。
      // アイテム明細の判断はMap/Reduceスクリプト内で行うため、ここでは基本的なIDとタイプのみを渡します。
      const suiteletUrl = url.resolveScript({
        scriptId: 'customscript_sw_sl_39_create_invoice',
        deploymentId: 'customdeploy_sw_sl_39_create_invoice',
        params: { id: vendTrnId, type: vendTrnType }
      });

      // ボタン押下時に呼び出されるクライアント関数を指定
      const createInvoiceButton = form.addButton({
        id: 'custpage_create_invoice_button', // ボタンのID
        label: 'Create Invoice',              // ボタンのラベル
        functionName: `redirectToCustTran('${suiteletUrl}')` // クライアントスクリプトの関数名とパラメータ
      });

      // 請求書が既に作成済みの場合、またはM/R処理実行中の場合、ボタンを無効化
      if (isInvoiceAlreadyCreated || isMrProcessRunning) {
        createInvoiceButton.isDisabled = true;
        let reason = isInvoiceAlreadyCreated ? '既に作成済み' : 'Create Invoice実行中';
        log.audit('ボタン追加スキップ', `Vendor Bill ID: ${vendTrnId} (Status: ${reason})`);
        return;
      }

    }
  };

  /**
  * レコードが保存される直前に実行される関数
  * @param {Object} context
  * @param {record.Record} context.newRecord - 保存されようとしているレコードオブジェクト
  * @param {string} context.type - イベントタイプ (Create, Editなど)
  */
  const beforeSubmit = (context) => {
    // レコードの作成時と編集時のみ実行
    if (context.type !== context.UserEventType.CREATE && context.type !== context.UserEventType.EDIT) {
      return;
    }

    const billRecord = context.newRecord;
    const lineCount = billRecord.getLineCount({ sublistId: 'item' });

    // 各アイテム明細行をループ
    for (let i = 0; i < lineCount; i++) {
      try {
        // 総額を取得
        const grossamt = billRecord.getSublistValue({ sublistId: 'item', fieldId: 'grossamt', line: i }) || 0;
        // カスタムフィールドに値を設定
        billRecord.setSublistValue({
          sublistId: 'item',
          fieldId: 'custcol_sw_grossamt',
          line: i,
          value: grossamt
        });

      } catch (e) {
        log.error({
          title: `明細行 ${i} の総額計算エラー`,
          details: e
        });
        // エラーが発生しても、他の行の処理は続行
      }
    }
  };

  return {
    beforeLoad, beforeSubmit
  };

});
