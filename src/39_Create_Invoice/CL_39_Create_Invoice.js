/**
 * @NApiVersion 2.1
 * @NScriptType ClientScript
 * @NModuleScope SameAccount
 */
define(['N/ui/dialog'], (dialog) => {
  /**
   * ページ初期化時に実行される関数 (今回は特に処理なし)
   */
  function pageInit() {
    // ページ初期化時に特別な処理は不要です
  }

  /**
   * ボタン押下時の処理：指定された URL へリダイレクトする
   * Map/Reduceスクリプトがバックグラウンドで処理するため、ここでは汎用的な確認のみを行います。
   * @param {string} SuiteletUrl - 新しいSuitelet の URL
   */
  function redirectToCustTran(SuiteletUrl) {

    // --- 確認ダイアログの表示 ---
    let options = {
      title: '請求書作成の確認',
      message: 'この支払請求書をもとに、バックグラウンドで請求書を作成します。\n続行しますか？'
    };

    dialog.confirm(options).then(function (result) {
      if (result) {
        // ユーザーが「OK」を選択した場合
        // ボタンを即座に無効化して、二重クリックを防ぐ
        const createInvoiceButton = document.getElementById('custpage_create_invoice_button');
        console.log('after cerateInvoice:', createInvoiceButton);
        if (createInvoiceButton) {
          createInvoiceButton.disabled = true;
          createInvoiceButton.value = '処理中...'; // ボタンのテキストを変更してフィードバック
        }
        // Suiteletへリダイレクト
        window.location.href = SuiteletUrl;
      } else {
        // ユーザーが「キャンセル」を選択した場合
        console.log('請求書作成がキャンセルされました。');
        dialog.alert({
          title: "キャンセル",
          message: "請求書作成処理がキャンセルされました。"
        });
      }
    }).catch(function (e) {
      // エラーハンドリング
      console.error('確認ダイアログエラー:', e.message);
      dialog.alert({
        title: "エラー",
        message: `確認中にエラーが発生しました: ${e.message}`
      });
    });
  }

  return {
    pageInit: pageInit,
    redirectToCustTran: redirectToCustTran
  };
});
