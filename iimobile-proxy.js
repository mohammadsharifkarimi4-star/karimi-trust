export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'POST') {
    return res.status(405).json({
      ok: false,
      error: 'فقط متد POST مجاز است.'
    });
  }

  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body || '{}')
      : (req.body || {});

    const action = String(body.action || '').trim().toLowerCase(); // 'balance' | 'topup' | 'bundle'
    const operator = String(body.operator || '').trim().toLowerCase();
    const phone = String(body.phone || '').replace(/\D/g, '');
    const amount = body.amount !== undefined && body.amount !== null ? Number(body.amount) : null;
    const bundleId = String(body.bundle_id || '').trim();

    const proxyBase = String(
      process.env.PROXY_BASE_URL ||
      process.env.IIMOBILE_PROXY_URL ||
      'http://161.97.150.196:1001'
    ).trim().replace(/\/+$/, '');

    const rawApiBase = String(
      process.env.IIMOBILE_API_BASE ||
      'https://recharge-apis.iimobile.af/v1/apis'
    ).trim().replace(/\/+$/, '');

    const apiBase = rawApiBase.endsWith('/v1/apis') ? rawApiBase : `${rawApiBase}/v1/apis`;

    const creditBundleId = String(
      process.env.IIMOBILE_CREDIT_BUNDLE_ID || '543212506'
    ).trim();

    const envToken = String(
      process.env.IIMOBILE_JWT_TOKEN ||
      process.env.IIMOBILE_TOKEN ||
      process.env.IIMOBILE_API_KEY ||
      ''
    ).trim().replace(/^Bearer\s+/i, '').trim();

    const reqAuth = String(req.headers?.authorization || '').trim().replace(/^Bearer\s+/i, '').trim();
    const authToken = reqAuth || envToken;

    const callProxy = async (method, path, payloadObj = null) => {
      const cleanPath = `/${String(path).replace(/^\/+/, '')}`;
      const targetUrl = `${apiBase}${cleanPath}`;
      const proxyUrl = `${proxyBase}/?url=${encodeURIComponent(targetUrl)}`;

      const headers = {
        'x-target-url': targetUrl
      };
      if (authToken) {
        headers['Authorization'] = `Bearer ${authToken}`;
      }
      if (payloadObj !== null) {
        headers['Content-Type'] = 'application/json';
      }

      const resp = await fetch(proxyUrl, {
        method,
        headers,
        body: payloadObj !== null ? JSON.stringify(payloadObj) : undefined,
        signal: AbortSignal.timeout(20000)
      });

      const text = await resp.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch (_) {
        data = { rawText: text };
      }

      return { ok: resp.ok, status: resp.status, data };
    };

    const extractTxId = (obj) => String(
      obj?.txid ?? obj?.txnid ?? obj?.transaction_id ?? obj?.id ??
      obj?.data?.txid ?? obj?.data?.txnid ?? obj?.data?.transaction_id ?? obj?.data?.id ?? ''
    ).trim();

    const isPositive = (obj) => {
      const st = obj?.status ?? obj?.data?.status;
      return st === 1 || st === 2 || st === '1' || st === '2' || st === true || obj?.success === true;
    };

    if (action === 'balance') {
      const balRes = await callProxy('GET', '/v1/api/account-info');
      const d = balRes.data || {};
      const balance = d.balance ?? d.user?.balance ?? null;
      return res.status(balRes.ok ? 200 : 400).json({
        ok: balRes.ok,
        kind: 'balance',
        balance,
        user: d.user || null,
        transactions: Array.isArray(d.transactions) ? d.transactions : [],
        message: d.msg || d.message || '',
        raw: d
      });
    }

    if (action !== 'topup' && action !== 'bundle') {
      return res.status(400).json({
        ok: false,
        error: 'نوع عملیات نامعتبر است. از balance، topup یا bundle استفاده کنید.'
      });
    }

    const effectiveBundleId = action === 'topup'
      ? (bundleId || creditBundleId)
      : bundleId;

    if (!operator || !phone || !effectiveBundleId || (action === 'topup' && (!amount || Number.isNaN(amount) || amount <= 0))) {
      return res.status(400).json({
        ok: false,
        error: 'اطلاعات ارسالی (اپراتور، شماره، شناسه بسته یا مبلغ) کامل نیست.'
      });
    }

    const initPayload = {
      operator,
      phone,
      bundle_id: effectiveBundleId
    };
    if (action === 'topup') {
      initPayload.amount = amount;
    }

    const initRes = await callProxy('POST', '/v1/api/initiate-transaction', initPayload);
    const initData = initRes.data || {};
    const txId = extractTxId(initData);

    if (!initRes.ok || (!isPositive(initData) && !txId)) {
      const reason = initData.msg || initData.message || initData.error || 'خطا در آغاز تراکنش';
      return res.status(400).json({
        ok: false,
        kind: action,
        operator,
        phone,
        bundle_id: effectiveBundleId,
        amount: action === 'topup' ? amount : (initData.finalAmount ?? initData.data?.finalAmount ?? null),
        txid: txId || null,
        reason,
        raw: initData
      });
    }

    const execPayload = { operator };
    if (txId) {
      execPayload.txnid = /^\d+$/.test(txId) && Number(txId) <= Number.MAX_SAFE_INTEGER
        ? Number(txId)
        : txId;
    }

    const execRes = await callProxy('POST', '/v1/api/execute-transaction', execPayload);
    const execData = execRes.data || {};
    const execOk = execRes.ok && isPositive(execData);
    const finalTxId = extractTxId(execData) || txId;
    const finalAmount =
      execData.finalAmount ?? execData.data?.finalAmount ??
      initData.finalAmount ?? initData.data?.finalAmount ??
      (action === 'topup' ? amount : null);
    const reason = execData.msg || execData.message || execData.error || initData.msg || '';

    return res.status(execOk ? 200 : 400).json({
      ok: execOk,
      kind: action,
      operator,
      phone,
      bundle_id: effectiveBundleId,
      amount: finalAmount,
      txid: finalTxId || null,
      reason,
      raw: execData
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err && err.message ? err.message : 'خطای ارتباط با پروکسی'
    });
  }
}
