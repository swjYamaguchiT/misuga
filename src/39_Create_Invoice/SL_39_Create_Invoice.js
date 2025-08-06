/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * @NModuleScope SameAccount
 */
define(['N/task', 'N/redirect', 'N/log', 'N/record'], (task, redirect, log, record) => {

  const onRequest = (context) => {
    if (context.request.method !== 'GET') {
      log.error('Invalid Request Method', 'GET requests are supported only.');
      context.response.write('Invalid request method.');
      return;
    }

    const { id: vendTrnId, type: vendTrnType } = context.request.parameters;

    if (!vendTrnId) {
      log.error('Missing Parameter', 'Vendor Bill ID is not provided.');
      context.response.write('Vendor Bill ID is missing.');
      return;
    }
    try {
      // 支払請求書レコードをロードし、処理実行中フラグを立てる
      record.submitFields({
        type: vendTrnType, // record.Type.VENDOR_BILL
        id: vendTrnId,
        values: {
          'custbody_sw_running_create_invoice': true // M/R処理実行中フラグをTrueに設定
        },
        options: {
          enableSourcing: false,
          ignoreMandatoryFields: true
        }
      });
      log.audit('Vendor Bill Updated', `Vendor Bill ID: ${vendTrnId} - custbody_sw_mr_running set to true.`);

      // Map/Reduceスクリプトをトリガー
      const mapReduceTask = task.create({
        taskType: task.TaskType.MAP_REDUCE,
        scriptId: 'customscript_sw_mr_39_create_invoice',      // 新しいMap/ReduceスクリプトのID
        deploymentId: 'customdeploy_sw_mr_39_create_invoice',  // Map/ReduceスクリプトのデプロイID
        params: {
          custscript_mr_vendor_bill_id: vendTrnId           // Map/Reduceに渡すパラメータ
        }
      });

      const taskId = mapReduceTask.submit();
      log.audit('Map/Reduce Task Submitted', `Map/Reduce task ${taskId} submitted for Vendor Bill ID: ${vendTrnId}`);

      // Map/Reduceスクリプトはバックグラウンドで実行されるため、すぐに元の支払請求書画面にリダイレクト
      redirect.toRecord({
        type: vendTrnType, // 通常は record.Type.VENDOR_BILL
        id: vendTrnId,
        isEditMode: false
      });

      log.audit('Redirected to Vendor Bill', `Redirected to Vendor Bill ID: ${vendTrnId} after triggering Map/Reduce.`);

    } catch (e) {
      log.error('Map/Reduce Submission Failed', `Failed to submit Map/Reduce task for Vendor Bill ID ${vendTrnId}: ${e.message}`);
      context.response.write(`Failed to initiate invoice creation: ${e.message}`);
      // エラーが発生した場合、念のためフラグをリセットするロジックを追加することも検討
      try {
        record.submitFields({
          type: vendTrnType,
          id: vendTrnId,
          values: {
            'custbody_sw_running_create_invoice': false
          },
          options: {
            enableSourcing: false,
            ignoreMandatoryFields: true
          }
        });
        log.audit('MR Flag Reset on Error', `Vendor Bill ID: ${vendTrnId} - custbody_sw_mr_running reset to false due to submission error.`);
      } catch (resetErr) {
        log.error('MR Flag Reset Failed', `Failed to reset MR flag for Vendor Bill ID ${vendTrnId}: ${resetErr.message}`);
        context.response.write(`Failed to MR Flag Reset: ${resetErr.message}`);
      }
    }
  };

  return {
    onRequest: onRequest
  };
});