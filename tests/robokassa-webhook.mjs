import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const robokassaTestPage = readFileSync(new URL('../public/robokassa-test.html', import.meta.url), 'utf8');
const mainAppScript = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
assert.match(mainAppScript, /const invoiceId = params\.get\('payment'\) === 'success' \? params\.get\('id'\) : null;/,
  'main app must recognize the Preview invoice ID returned through the Production Worker');
assert.match(mainAppScript, /'id=' \+ encodeURIComponent\(invoiceId\)/,
  'main app must poll payment status by invoice ID for test payments without Shp_ref');
assert.match(robokassaTestPage, /params\.get\('payment'\) === 'success' && \(params\.get\('ref'\) \|\| params\.get\('id'\)\)/,
  'Robokassa browser return must recognize InvId when the test flow omits Shp_ref');
assert.match(robokassaTestPage, /'id=' \+ encodeURIComponent\(order\.id\)/,
  'test page must poll payment status by InvId when no client reference is returned');
assert.match(robokassaTestPage, /полная цена выбранного тарифа: 990 \/ 1 990 \/ 3 990 ₽/,
  'test page must display the real selected tariff price, not the obsolete 10 RUB amount');
import {
  robokassaWebhook,
  paymentStatus,
  robokassaResultSignature,
  testCheckout,
  completeTestCheckout
} from '../_worker.js';
import worker from '../_worker.js';

// Minimal in-memory D1 double. It implements only the SQL used by the real
// webhook, saveMemberPlan and paymentStatus handlers; no network or credentials.
class MockD1 {
  constructor() {
    this.orders = new Map();
    this.payments = new Map();
    this.subscriptions = new Map();
    this.profiles = new Map();
    this.plans = new Map();
    this.failNextBatch = false;
    this.failBatchAt = null;
    this.batchCalls = 0;
    this.nextInvId = 100;
  }

  prepare(sql) {
    const db = this;
    let args = [];
    return {
      sql,
      get args() { return args; },
      bind(...values) { args = values; return this; },
      async first() {
        if (sql.includes('SELECT COUNT(*) AS n FROM request_log')) return { n: 0 };
        if (sql.startsWith('INSERT INTO pending_orders')) {
          const [client_ref, plan, amount, customer_contact, profile_json, plan_json, status, created_at, updated_at, pd_consent_at, pd_policy_version, offer_accepted_at, offer_version, is_test] = args;
          const inv_id = db.nextInvId++;
          db.orders.set(inv_id, { inv_id, client_ref, plan, amount, customer_contact, profile_json, plan_json, status, created_at, updated_at, pd_consent_at, pd_policy_version, offer_accepted_at, offer_version, is_test });
          return { inv_id };
        }
        if (sql.includes('FROM pending_orders WHERE inv_id=?')) return db.orders.get(Number(args[0])) || null;
        if (sql.includes('FROM pending_orders WHERE client_ref=?')) {
          return [...db.orders.values()].find(row => row.client_ref === args[0]) || null;
        }
        if (sql.includes('FROM subscriptions WHERE payment_id=?')) {
          return [...db.subscriptions.values()].find(row => row.payment_id === args[0]) || null;
        }
        if (sql.includes('SELECT id FROM weekly_plans WHERE access_token=?')) {
          return db.plans.has(args[0]) ? { id: args[0] } : null;
        }
        if (sql.includes('SELECT * FROM subscriptions WHERE access_token=?')) {
          return [...db.subscriptions.values()].find(row => row.access_token === args[0] && row.status === 'active' && (!row.expires_at || row.expires_at > args[1])) || null;
        }
        if (sql.includes('SELECT profile_json FROM profiles WHERE access_token=?')) {
          return db.profiles.get(args[0]) || null;
        }
        if (sql.includes('SELECT plan_json FROM weekly_plans WHERE access_token=?')) {
          return db.plans.get(args[0]) || null;
        }
        if (sql.includes('INNER JOIN profiles') && sql.includes('INNER JOIN weekly_plans')) {
          const sub = [...db.subscriptions.values()].find(row =>
            row.client_ref === args[0] && row.status === 'active' &&
            (!row.expires_at || row.expires_at > args[1])
          );
          return sub && db.profiles.has(sub.access_token) && db.plans.has(sub.access_token)
            ? { plan: sub.plan, status: sub.status, access_token: sub.access_token, updated_at: sub.updated_at, expires_at: sub.expires_at }
            : null;
        }
        return null;
      },
      async all() {
        if (sql.includes('PRAGMA table_info(pending_orders)')) {
          return { results: ['pd_consent_at','pd_policy_version','offer_accepted_at','offer_version','is_test'].map(name => ({ name })) };
        }
        return { results: [] };
      },
      async run() {
        if (sql.startsWith('INSERT INTO request_log')) return { meta: { changes: 1 } };
        if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX') || sql.startsWith('ALTER TABLE')) {
          return { meta: { changes: 0 } };
        }
        if (sql.startsWith('INSERT INTO payments')) {
          db.payments.set(args[0], { id: args[0], status: args[1], plan: args[2], amount: args[3] });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith('INSERT INTO subscriptions')) {
          const [id,payment_id,client_ref,plan,status,access_token,customer_contact,created_at,updated_at,expires_at] = args;
          if (![...db.subscriptions.values()].some(row => row.payment_id === payment_id || row.client_ref === client_ref)) {
            db.subscriptions.set(id, { id,payment_id,client_ref,plan,status,access_token,customer_contact,created_at,updated_at,expires_at });
          }
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE pending_orders SET status='paid'")) {
          const row = db.orders.get(Number(args[1]));
          if (row) { row.status = 'paid'; row.updated_at = args[0]; }
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      }
    };
  }

  async batch(statements) {
    this.batchCalls++;
    if (this.failNextBatch) {
      this.failNextBatch = false;
      throw new Error('simulated D1 batch failure');
    }
    // Apply to copies so this test double mirrors D1's all-or-nothing batch.
    const payments = new Map(this.payments);
    const subscriptions = new Map(this.subscriptions);
    const profiles = new Map(this.profiles);
    const plans = new Map(this.plans);
    const orders = new Map([...this.orders].map(([id, row]) => [id, { ...row }]));
    for (let index = 0; index < statements.length; index++) {
      if (this.failBatchAt === index) {
        this.failBatchAt = null;
        throw new Error('simulated D1 mid-batch failure');
      }
      const statement = statements[index];
      const sql = statement.sql;
      const args = statement.args;
      if (sql.startsWith('INSERT INTO payments')) {
        payments.set(args[0], { id: args[0], status: args[1], plan: args[2], amount: args[3] });
      } else if (sql.startsWith('INSERT INTO subscriptions')) {
        const [id,payment_id,client_ref,plan,status,access_token,customer_contact,created_at,updated_at,expires_at] = args;
        if (![...subscriptions.values()].some(row => row.payment_id === payment_id || row.client_ref === client_ref)) {
          subscriptions.set(id, { id,payment_id,client_ref,plan,status,access_token,customer_contact,created_at,updated_at,expires_at });
        }
      } else if (sql.startsWith('INSERT INTO profiles')) {
        const sub = [...subscriptions.values()].find(row => row.payment_id === args[2]);
        if (sub) profiles.set(sub.access_token, { access_token: sub.access_token, profile_json: args[0] });
      } else if (sql.startsWith('UPDATE weekly_plans')) {
        const sub = [...subscriptions.values()].find(row => row.payment_id === args[2]);
        const row = sub && plans.get(sub.access_token);
        if (row) row.plan_json = args[0];
      } else if (sql.startsWith('INSERT INTO weekly_plans')) {
        const sub = [...subscriptions.values()].find(row => row.payment_id === args[3]);
        if (sub && !plans.has(sub.access_token)) {
          plans.set(sub.access_token, { id: sub.access_token, access_token: sub.access_token, plan_json: args[0] });
        }
      } else if (sql.startsWith("UPDATE pending_orders SET status='paid'")) {
        const [updatedAt,invId,paymentId] = args;
        const row = orders.get(Number(invId));
        const sub = [...subscriptions.values()].find(item => item.payment_id === paymentId);
        if (row && payments.has(paymentId) && sub && profiles.has(sub.access_token) && plans.has(sub.access_token)) {
          row.status = 'paid';
          row.updated_at = updatedAt;
        }
      }
    }
    this.payments = payments;
    this.subscriptions = subscriptions;
    this.profiles = profiles;
    this.plans = plans;
    this.orders = orders;
    return [];
  }
}

// Robokassa's published MD5 examples use lowercase hexadecimal signatures.
assert.match(robokassaResultSignature('990.00', '42', 'test-password-2', {}), /^[a-f0-9]{32}$/);

const password2 = 'test-password-2';
const env = { DB: new MockD1(), ROBOKASSA_IS_TEST: '0', ROBOKASSA_TEST_PASSWORD2: password2 };
const order = {
  inv_id: 42,
  client_ref: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  plan: 'Питание',
  amount: '990.00',
  customer_contact: 'test@example.invalid',
  profile_json: JSON.stringify({ name: 'Тестовый клиент' }),
  plan_json: JSON.stringify({ plan: 'Питание', week: [{ day: 'День 1' }] }),
  status: 'pending',
  is_test: 1,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString()
};
env.DB.orders.set(order.inv_id, { ...order });

function callback(overrides = {}, signingPassword = password2) {
  const fields = {
    OutSum: '990.00',
    InvId: '42',
    Shp_ref: order.client_ref,
    ...overrides
  };
  fields.SignatureValue = robokassaResultSignature(fields.OutSum, fields.InvId, signingPassword, fields);
  return new Request('https://fitalpro.test/webhooks/robokassa', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields)
  });
}

async function status() {
  return paymentStatus(new Request(
    'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
    { headers: { Cookie: 'fitalpro_checkout_' + order.client_ref + '=' + order.client_ref } }
  ), env);
}

const malformedReference = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=not-a-uuid-reference'
), env);
assert.equal(malformedReference.status, 400, 'payment recovery must reject malformed references');

// A newer pending checkout must not overwrite authorization for this order.
const multiCookieStatus = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
  { headers: { Cookie: 'fitalpro_checkout_other=other; fitalpro_checkout_' + order.client_ref + '=' + order.client_ref } }
), env);
assert.equal((await multiCookieStatus.json()).status, 'pending');
const mismatchedCookieStatus = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
  { headers: { Cookie: 'fitalpro_checkout_' + order.client_ref + '=different-ref' } }
), env);
assert.equal((await mismatchedCookieStatus.json()).status, 'pending');

// Before a confirmed callback, there must be no access token.
let response = await status();
let payload = await response.json();
assert.equal(payload.status, 'pending');
assert.equal(payload.access_token, undefined);

response = await robokassaWebhook(callback(), env);
assert.equal(response.status, 200);
assert.equal(await response.text(), 'OK42');
assert.equal(env.DB.orders.get(42).status, 'paid');
assert.equal(env.DB.payments.size, 1);
assert.ok(env.DB.payments.has('robokassa-test-42'), 'test payment must use a separate payment identifier');
assert.equal(env.DB.subscriptions.size, 1);
assert.equal(env.DB.profiles.size, 1);
assert.equal(env.DB.plans.size, 1);

response = await status();
payload = await response.json();
assert.equal(payload.status, 'active');
assert.ok(payload.access_token, 'access token is released only after profile and plan are stored');
const originalToken = payload.access_token;

// A paid customer can recover access with the unguessable UUIDv4 order reference (122 random bits)
// even if the browser's HttpOnly checkout cookie was cleared.
const referenceRecovery = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref
), env);
const recoveredPayload = await referenceRecovery.json();
assert.equal(recoveredPayload.status, 'active');
assert.equal(recoveredPayload.access_token, payload.access_token);

// Invoice IDs are sequential and are not bearer credentials: without the
// order-specific HttpOnly cookie they must not disclose an access token.
const invoiceWithoutCookie = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?id=' + order.inv_id
), env);
const invoiceWithoutCookiePayload = await invoiceWithoutCookie.json();
assert.equal(invoiceWithoutCookiePayload.status, 'pending');
assert.equal(invoiceWithoutCookiePayload.access_token, undefined);

// Replaying the same signed ResultURL must be idempotent: one payment,
// one subscription, same token, no duplicate profile/plan rows.
response = await robokassaWebhook(callback(), env);
assert.equal(response.status, 200);
assert.equal(await response.text(), 'OK42');
assert.equal(env.DB.payments.size, 1);
assert.equal(env.DB.subscriptions.size, 1);
response = await status();
payload = await response.json();
assert.equal(payload.access_token, originalToken);

// Wrong signature and wrong amount must not write payment/subscription/access.
const beforePayments = env.DB.payments.size;
const beforeSubs = env.DB.subscriptions.size;
const badSignature = new Request('https://fitalpro.test/webhooks/robokassa', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ OutSum: '990.00', InvId: '42', Shp_ref: order.client_ref, SignatureValue: 'BAD' })
});
response = await robokassaWebhook(badSignature, env);
assert.equal(response.status, 403);
assert.equal(env.DB.payments.size, beforePayments);
assert.equal(env.DB.subscriptions.size, beforeSubs);

const wrongReference = await robokassaWebhook(callback({ Shp_ref: 'different-order' }), env);
assert.equal(wrongReference.status, 400);
assert.equal(env.DB.payments.size, beforePayments);
assert.equal(env.DB.subscriptions.size, beforeSubs);

const callbackWithoutReference = { OutSum: '990.00', InvId: '42' };
callbackWithoutReference.SignatureValue = robokassaResultSignature(
  callbackWithoutReference.OutSum, callbackWithoutReference.InvId, password2, callbackWithoutReference
);
const missingReference = await robokassaWebhook(new Request('https://fitalpro.test/webhooks/robokassa', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(callbackWithoutReference)
}), env);
assert.equal(missingReference.status, 400, 'ResultURL without the exact Shp_ref must be rejected even in test mode');
assert.equal(env.DB.payments.size, beforePayments);
assert.equal(env.DB.subscriptions.size, beforeSubs);

const wrongAmount = await robokassaWebhook(callback({ OutSum: '1.00' }), env);
assert.equal(wrongAmount.status, 400);
assert.equal(env.DB.payments.size, beforePayments);
assert.equal(env.DB.subscriptions.size, beforeSubs);

// A storage failure after payment notification must not mark the order paid
// or release access. Retrying the same notification must finish activation.
const retryEnv = { ...env, DB: new MockD1() };
retryEnv.DB.orders.set(42, { ...order });
retryEnv.DB.failBatchAt = 2;
await assert.rejects(() => robokassaWebhook(callback(), retryEnv), /simulated D1 mid-batch failure/);
assert.equal(retryEnv.DB.payments.size, 0, 'mid-batch failure must roll back the payment record');
assert.equal(retryEnv.DB.subscriptions.size, 0, 'mid-batch failure must roll back the subscription');
assert.equal(retryEnv.DB.profiles.size, 0, 'mid-batch failure must not leave a partial profile');
assert.equal(retryEnv.DB.plans.size, 0, 'mid-batch failure must not leave a partial plan');
assert.equal(retryEnv.DB.orders.get(42).status, 'pending');
let retryResponse = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
  { headers: { Cookie: 'fitalpro_checkout_' + order.client_ref + '=' + order.client_ref } }
), retryEnv);
let retryPayload = await retryResponse.json();
assert.equal(retryPayload.status, 'pending');
assert.equal(retryPayload.access_token, undefined);

retryResponse = await robokassaWebhook(callback(), retryEnv);
assert.equal(retryResponse.status, 200);
assert.equal(retryEnv.DB.orders.get(42).status, 'paid');
retryResponse = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
  { headers: { Cookie: 'fitalpro_checkout_' + order.client_ref + '=' + order.client_ref } }
), retryEnv);
retryPayload = await retryResponse.json();
assert.equal(retryPayload.status, 'active');
assert.ok(retryPayload.access_token);


// Two simultaneous deliveries of the same notification must converge on the
// same unique payment/subscription rather than issuing two access tokens.
const concurrentEnv = { ...env, DB: new MockD1() };
concurrentEnv.DB.orders.set(42, { ...order });
const concurrentResults = await Promise.all([
  robokassaWebhook(callback(), concurrentEnv),
  robokassaWebhook(callback(), concurrentEnv)
]);
assert.deepEqual(concurrentResults.map(item => item.status), [200, 200]);
assert.equal(concurrentEnv.DB.payments.size, 1);
assert.equal(concurrentEnv.DB.subscriptions.size, 1);
const concurrentTokens = [...concurrentEnv.DB.subscriptions.values()].map(item => item.access_token);
assert.equal(new Set(concurrentTokens).size, 1);
const concurrentStatus = await paymentStatus(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + order.client_ref,
  { headers: { Cookie: 'fitalpro_checkout_' + order.client_ref + '=' + order.client_ref } }
), concurrentEnv);
const concurrentPayload = await concurrentStatus.json();
assert.equal(concurrentPayload.status, 'active');
assert.equal(concurrentPayload.access_token, concurrentTokens[0]);

// The test-only checkout endpoint is closed unless the private access key matches.
const deniedTestCheckout = await testCheckout(new Request('https://fitalpro.test/api/checkout-test', {
  method: 'POST',
  headers: { 'X-Fital-Test-Key': 'wrong-key', 'content-type': 'application/json' },
  body: '{}'
}), { ROBOKASSA_TEST_ACCESS_KEY: 'expected-key' });
assert.equal(deniedTestCheckout.status, 404);

const deniedTestCompletion = await completeTestCheckout(new Request('https://fitalpro.test/api/checkout-test/complete', {
  method: 'POST',
  headers: { 'X-Fital-Test-Key': 'wrong-key', 'content-type': 'application/json' },
  body: JSON.stringify({ client_ref: 'a'.repeat(32) })
}), { ROBOKASSA_TEST_ACCESS_KEY: 'expected-key' });
assert.equal(deniedTestCompletion.status, 404, 'test completion must reject an invalid access key');

// Production orders continue to use Password #2 even while test credentials
// are present and the global Worker mode remains production (0).
const livePassword2 = 'live-password-2';
const liveEnv = {
  DB: new MockD1(),
  ROBOKASSA_IS_TEST: '0',
  ROBOKASSA_PASSWORD2: livePassword2,
  ROBOKASSA_TEST_PASSWORD2: password2
};
liveEnv.DB.orders.set(42, { ...order, is_test: 0 });
const liveCallback = await robokassaWebhook(callback({ Shp_ref: order.client_ref }, livePassword2), liveEnv);
assert.equal(liveCallback.status, 200);
assert.ok(liveEnv.DB.payments.has('robokassa-42'));
assert.equal(liveEnv.DB.payments.has('robokassa-test-42'), false);

console.log('PASS: Robokassa webhook idempotency, validation, retry and access-gating tests');

function makeCheckoutAi() {
  return {
    async run(_model, input) {
      const prompt = input?.messages?.[1]?.content || '';
      const block = prompt.match(/БЛОК: дни (\d+)–(\d+) из (\d+)/);
      const requestedDays = block ? Number(block[2]) - Number(block[1]) + 1 : 7;
      const week = Array.from({ length: requestedDays }, (_, index) => {
        const dayInWeek = index % 7;
        const trainingDay = dayInWeek === 0 || dayInWeek === 2 || dayInWeek === 4;
        return {
          day: 'День ' + (index + 1),
          trainingDay,
          breakfast: 'Овсяная каша с бананом',
          breakfastRecipe: 'Свари хлопья на молоке до мягкости и добавь нарезанный банан.',
          breakfastIngredients: [['oats_dry', 80], ['milk_2pct', 200], ['banana', 120]],
          lunch: 'Курица с рисом и брокколи',
          lunchRecipe: 'Отвари рис, запеки курицу и приготовь брокколи на пару.',
          lunchIngredients: [['chicken_raw', 100], ['rice_dry', 85], ['broccoli', 100]],
          snack: 'Йогурт с яблоком и миндалём',
          snackRecipe: 'Нарежь яблоко и подай с йогуртом и миндалём.',
          snackIngredients: [['greek_yogurt', 150], ['apple', 150], ['almonds', 15]],
          dinner: 'Лосось с картофелем и овощами',
          dinnerRecipe: 'Запеки лосось с картофелем, подай с овощами.',
          dinnerIngredients: [['salmon_raw', 100], ['potato_raw', 200], ['olive_oil', 28], ['tomato', 100], ['avocado', 50]],
          workout: trainingDay ? 'Разминка, приседания 3×10, тяга 3×10, заминка' : 'Прогулка и восстановление'
        };
      });
      return { response: JSON.stringify({ intro: 'План создан по тестовой анкете.', week, tips: ['Пейте воду по жажде.'] }) };
    }
  };
}

// End-to-end server flow: tariff/questionnaire -> preview/payment URL -> signed
// Robokassa notification -> subscription -> saved plan/profile -> cabinet APIs.
// This uses only in-memory D1, a deterministic AI fixture and test credentials;
// it never sends a payment to Robokassa or touches production settings.
const flowDb = new MockD1();
const flowEnv = {
  DB: flowDb,
  AI: makeCheckoutAi(),
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_IS_TEST: '0',
  ROBOKASSA_MERCHANT_LOGIN: 'fitalpro',
  ROBOKASSA_TEST_PASSWORD1: 'flow-test-password-1',
  ROBOKASSA_TEST_PASSWORD2: 'flow-test-password-2',
  ROBOKASSA_TEST_ACCESS_KEY: 'flow-test-access-key'
};
const flowProfile = {
  name: 'Тестовый клиент',
  sex: 'female',
  age: 30,
  height: 170,
  weight: 70,
  activity: 'medium',
  goal: 'maintenance',
  training: 'mixed',
  days: 3,
  preferences: 'Без ограничений'
};
// Regression: when generative AI is unavailable, checkout must refuse to
// create an order or payment URL rather than sell a catalog fallback as AI.
const quotaDb = new MockD1();
const quotaEnv = {
  ...flowEnv,
  DB: quotaDb,
  AI: {
    async run() {
      throw new Error('4006: you have used up your daily free allocation of 10,000 neurons');
    }
  }
};
const quotaCheckoutResponse = await worker.fetch(new Request('https://fitalpro.test/api/checkout-test', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-Fital-Test-Key': quotaEnv.ROBOKASSA_TEST_ACCESS_KEY
  },
  body: JSON.stringify({
    plan: 'Питание',
    contact: 'quota-test@example.invalid',
    profile: flowProfile,
    pd_consent: true,
    offer_accepted: true
  })
}), quotaEnv);
assert.equal(quotaCheckoutResponse.status, 503,
  'daily Cloudflare AI quota exhaustion must block checkout before creating payment');
const quotaCheckoutPayload = await quotaCheckoutResponse.json();
assert.equal(quotaCheckoutPayload.ok, undefined);
assert.match(quotaCheckoutPayload.error, /ИИ временно недоступен|ИИ.*недоступен/i);
assert.equal(quotaDb.orders.size, 0, 'no pending order or Robokassa payment may be created without a generative AI plan');

const checkoutResponse = await worker.fetch(new Request('https://fitalpro.test/api/checkout-test', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-Fital-Test-Key': flowEnv.ROBOKASSA_TEST_ACCESS_KEY
  },
  body: JSON.stringify({
    plan: 'Питание',
    contact: 'flow-test@example.invalid',
    profile: flowProfile,
    pd_consent: true,
    offer_accepted: true
  })
}), flowEnv);
assert.equal(checkoutResponse.status, 200, 'a valid questionnaire must produce a checkout response');
const checkoutPayload = await checkoutResponse.json();
assert.equal(checkoutPayload.ok, true);
assert.equal(checkoutPayload.preview.firstDay.day, 'День 1');
assert.equal(checkoutPayload.preview.firstDay.breakfastIngredients.length > 0, true);
assert.equal(checkoutPayload.week, undefined, 'the full paid plan must not be returned before payment');
const checkoutCookie = (checkoutResponse.headers.get('set-cookie') || '').split(';')[0];
assert.match(checkoutCookie, /^fitalpro_checkout_[a-f0-9]+=[a-f0-9]+$/);
const paymentUrl = new URL(checkoutPayload.confirmation_url);
const invId = paymentUrl.searchParams.get('InvId');
const clientRef = flowDb.orders.get(Number(invId))?.client_ref;
assert.ok(invId && clientRef, 'the saved order must retain its internal client reference');
assert.equal(paymentUrl.searchParams.get('Shp_ref'), clientRef,
  'test payment link must carry the exact client reference used by the order');
const expectedFlowReceipt = encodeURIComponent(JSON.stringify({ items: [{
  name: 'Fital Pro — Питание, 7 дней', quantity: 1, sum: 990,
  payment_method: 'full_prepayment', payment_object: 'service', tax: 'none'
}] }));
assert.equal(paymentUrl.searchParams.get('Receipt'), expectedFlowReceipt,
  'test payment link must restore the Receipt used by the previously accepted flow');
assert.equal(paymentUrl.searchParams.get('OutSum'), '990.00',
  'test payment link must charge the selected tariff amount');
assert.equal(flowDb.orders.get(Number(invId)).plan, 'Питание');
assert.equal(flowDb.orders.get(Number(invId)).amount, '990.00');
assert.equal(paymentUrl.searchParams.get('IsTest'), '1');
assert.equal(paymentUrl.searchParams.get('Description'), 'Fital Pro — Питание, 7 дней');

const lockedPlanResponse = await worker.fetch(new Request('https://fitalpro.test/api/plan'), flowEnv);
assert.equal(lockedPlanResponse.status, 403, 'full plan must remain locked before the payment notification');

// The shop's configured ResultURL is the Worker root. This signed callback
// must be what changes the newly-created pending order into an active subscription.
assert.equal(flowDb.orders.get(Number(invId)).status, 'pending',
  'the order must still be pending immediately before the ResultURL callback');
const rootCallbackFields = {
  OutSum: String(flowDb.orders.get(Number(invId)).amount),
  InvId: String(invId),
  Shp_ref: clientRef
};
rootCallbackFields.SignatureValue = robokassaResultSignature(
  rootCallbackFields.OutSum,
  rootCallbackFields.InvId,
  flowEnv.ROBOKASSA_TEST_PASSWORD2,
  rootCallbackFields
);
const rootCallbackResponse = await worker.fetch(new Request('https://fitalpro.test/', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(rootCallbackFields)
}), flowEnv);
assert.equal(rootCallbackResponse.status, 200);
assert.equal(await rootCallbackResponse.text(), 'OK' + invId,
  'configured root ResultURL must acknowledge the signed callback');

// A browser redirect may also use POST and share the same root URL.
// Password #1 must produce a safe GET redirect, never payment activation.
const redirectDb = new MockD1();

// The configured ResultURL can use GET. Password #2 must still activate access.
const getResultRef = 'f'.repeat(32);
redirectDb.orders.set(78, {
  ...order,
  inv_id: 78,
  client_ref: getResultRef,
  status: 'pending',
  is_test: 1
});
const getResultFields = {
  OutSum: '990.00',
  InvId: '78',
  Shp_ref: getResultRef
};
getResultFields.SignatureValue = robokassaResultSignature(
  getResultFields.OutSum,
  getResultFields.InvId,
  flowEnv.ROBOKASSA_TEST_PASSWORD2,
  getResultFields
);
const getResultUrl = new URL('https://fitalpro.test/');
for (const [key, value] of Object.entries(getResultFields)) getResultUrl.searchParams.set(key, value);
const getResultResponse = await worker.fetch(new Request(getResultUrl, { method: 'GET' }), {
  DB: redirectDb,
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_TEST_PASSWORD1: flowEnv.ROBOKASSA_TEST_PASSWORD1,
  ROBOKASSA_TEST_PASSWORD2: flowEnv.ROBOKASSA_TEST_PASSWORD2
});
assert.equal(getResultResponse.status, 200);
assert.equal(await getResultResponse.text(), 'OK78');
assert.equal(redirectDb.orders.get(78).status, 'paid',
  'GET ResultURL signed with Password #2 must activate the test order');

// A GET buyer return signed with Password #1 only serves the homepage.
const getBuyerRef = 'a'.repeat(32);
redirectDb.orders.set(79, {
  ...order,
  inv_id: 79,
  client_ref: getBuyerRef,
  status: 'pending',
  is_test: 1
});
const getBuyerFields = {
  OutSum: '990.00',
  InvId: '79'
};
getBuyerFields.SignatureValue = robokassaResultSignature(
  getBuyerFields.OutSum,
  getBuyerFields.InvId,
  flowEnv.ROBOKASSA_TEST_PASSWORD1,
  getBuyerFields
);
const getBuyerUrl = new URL('https://fitalpro.test/');
for (const [key, value] of Object.entries(getBuyerFields)) getBuyerUrl.searchParams.set(key, value);
const paymentsBeforeGetBuyer = redirectDb.payments.size;
const subscriptionsBeforeGetBuyer = redirectDb.subscriptions.size;
const getBuyerResponse = await worker.fetch(new Request(getBuyerUrl, { method: 'GET' }), {
  DB: redirectDb,
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_TEST_PASSWORD1: flowEnv.ROBOKASSA_TEST_PASSWORD1,
  ROBOKASSA_TEST_PASSWORD2: flowEnv.ROBOKASSA_TEST_PASSWORD2,
  ASSETS: { fetch: async () => new Response('homepage') }
});
assert.equal(getBuyerResponse.status, 200);
assert.equal(await getBuyerResponse.text(), 'homepage');
assert.equal(redirectDb.orders.get(79).status, 'pending',
  'GET SuccessURL signed with Password #1 must not mark the order paid');
assert.equal(redirectDb.payments.size, paymentsBeforeGetBuyer,
  'GET SuccessURL signed with Password #1 must not add a payment');
assert.equal(redirectDb.subscriptions.size, subscriptionsBeforeGetBuyer,
  'GET SuccessURL signed with Password #1 must not add a subscription');

// A browser redirect may also use POST and share the same root URL.
const paymentsBeforePostBuyer = redirectDb.payments.size;
const subscriptionsBeforePostBuyer = redirectDb.subscriptions.size;
const redirectRef = 'd'.repeat(32);
redirectDb.orders.set(77, {
  ...order,
  inv_id: 77,
  client_ref: redirectRef,
  status: 'pending',
  is_test: 1
});
const redirectFields = {
  OutSum: '990.00',
  InvId: '77',
  Shp_ref: redirectRef
};
redirectFields.SignatureValue = robokassaResultSignature(
  redirectFields.OutSum,
  redirectFields.InvId,
  flowEnv.ROBOKASSA_TEST_PASSWORD1,
  redirectFields
);
const postBuyerRedirect = await worker.fetch(new Request('https://fitalpro.test/?payment=success', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(redirectFields)
}), {
  DB: redirectDb,
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_TEST_PASSWORD1: flowEnv.ROBOKASSA_TEST_PASSWORD1,
  ROBOKASSA_TEST_PASSWORD2: flowEnv.ROBOKASSA_TEST_PASSWORD2
});
assert.equal(postBuyerRedirect.status, 303, 'Password #1 POST return must redirect to the homepage');
const buyerRedirectUrl = new URL(postBuyerRedirect.headers.get('location'));
assert.equal(buyerRedirectUrl.pathname, '/');
assert.equal(buyerRedirectUrl.searchParams.get('payment'), 'success');
assert.equal(buyerRedirectUrl.searchParams.get('id'), '77');
assert.equal(buyerRedirectUrl.searchParams.get('ref'), redirectRef,
  'Password #1 browser return must preserve the signed order reference for cookie-free recovery');
assert.equal(redirectDb.orders.get(77).status, 'pending',
  'SuccessURL signed with Password #1 must not mark the order paid');
assert.equal(redirectDb.payments.size, paymentsBeforePostBuyer,
  'SuccessURL signed with Password #1 must not create a payment');
assert.equal(redirectDb.subscriptions.size, subscriptionsBeforePostBuyer,
  'SuccessURL signed with Password #1 must not create a subscription');
assert.equal(flowDb.orders.get(Number(invId)).status, 'paid',
  'the root ResultURL callback must mark the pending order as paid');
assert.equal(flowDb.payments.size, 1);
assert.equal(flowDb.subscriptions.size, 1);
assert.equal(flowDb.profiles.size, 1);
assert.equal(flowDb.plans.size, 1);

const flowStatusResponse = await worker.fetch(new Request(
  'https://fitalpro.test/api/payment-status?ref=' + encodeURIComponent(clientRef),
  { headers: { Cookie: checkoutCookie } }
), flowEnv);
assert.equal(flowStatusResponse.status, 200);
const flowStatus = await flowStatusResponse.json();
assert.equal(flowStatus.status, 'active');
assert.ok(flowStatus.access_token, 'payment confirmation must release the access token');

const authorization = { Authorization: 'Bearer ' + flowStatus.access_token };
const [cabinetResponse, planResponse, profileResponse] = await Promise.all([
  worker.fetch(new Request('https://fitalpro.test/api/me', { headers: authorization }), flowEnv),
  worker.fetch(new Request('https://fitalpro.test/api/plan', { headers: authorization }), flowEnv),
  worker.fetch(new Request('https://fitalpro.test/api/profile', { headers: authorization }), flowEnv)
]);
assert.equal(cabinetResponse.status, 200);
assert.equal(planResponse.status, 200);
assert.equal(profileResponse.status, 200);
const [cabinet, savedPlan, savedProfile] = await Promise.all([
  cabinetResponse.json(), planResponse.json(), profileResponse.json()
]);
assert.equal(cabinet.subscription.plan, 'Питание');
assert.equal(cabinet.subscription.status, 'active');
assert.equal(savedPlan.plan.week.length, 7);
assert.equal(savedPlan.plan.week[0].day, 'День 1');
assert.equal(savedProfile.profile.name, flowProfile.name);

// Keep the protected card-free helper covered separately; it must not be
// confused with the ResultURL callback path tested above.
const simulationDb = new MockD1();
const simulationRef = 'c'.repeat(32);
simulationDb.orders.set(501, {
  ...order,
  inv_id: 501,
  client_ref: simulationRef,
  status: 'pending',
  is_test: 1
});
const simulationEnv = {
  DB: simulationDb,
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_IS_TEST: '0',
  ROBOKASSA_TEST_ACCESS_KEY: flowEnv.ROBOKASSA_TEST_ACCESS_KEY,
  ROBOKASSA_TEST_PASSWORD2: flowEnv.ROBOKASSA_TEST_PASSWORD2
};
const completionResponse = await worker.fetch(new Request('https://fitalpro.test/api/checkout-test/complete', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-Fital-Test-Key': simulationEnv.ROBOKASSA_TEST_ACCESS_KEY
  },
  body: JSON.stringify({ client_ref: simulationRef })
}), simulationEnv);
assert.equal(completionResponse.status, 200);
const completionPayload = await completionResponse.json();
assert.equal(completionPayload.ok, true);
assert.equal(completionPayload.simulated, true);
assert.equal(completionPayload.inv_id, 501);
assert.equal(simulationDb.orders.get(501).status, 'paid');

// The internal completion route must never complete an order created in live mode.
const liveCompletionDb = new MockD1();
const liveClientRef = 'b'.repeat(32);
liveCompletionDb.orders.set(88, { ...order, inv_id: 88, client_ref: liveClientRef, is_test: 0, status: 'pending' });
const liveCompletionEnv = {
  DB: liveCompletionDb,
  FITALPRO_PREVIEW_CI: '1',
  ROBOKASSA_IS_TEST: '0',
  ROBOKASSA_TEST_ACCESS_KEY: flowEnv.ROBOKASSA_TEST_ACCESS_KEY,
  ROBOKASSA_TEST_PASSWORD2: flowEnv.ROBOKASSA_TEST_PASSWORD2
};
const liveCompletion = await worker.fetch(new Request('https://fitalpro.test/api/checkout-test/complete', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'X-Fital-Test-Key': liveCompletionEnv.ROBOKASSA_TEST_ACCESS_KEY
  },
  body: JSON.stringify({ client_ref: liveClientRef })
}), liveCompletionEnv);
assert.equal(liveCompletion.status, 404, 'test completion must reject a production order');
assert.equal(liveCompletionDb.orders.get(88).status, 'pending');
assert.equal(liveCompletionDb.payments.size, 0, 'test route must not create a payment for production orders');

// Production ResultURL bridge: the existing test access key authenticates
// the Production signer and the callback relay. Robokassa passwords remain in
// Production; Preview owns the order and all subscription writes.
const bridgeKey = 'existing-production-test-access-key';
const previewBridgeDb = new MockD1();
previewBridgeDb.orders.set(42, { ...order, inv_id: 42, amount: '990.00', is_test: 1, status: 'pending' });
const previewBridgeEnv = {
  DB: previewBridgeDb,
  FITALPRO_PREVIEW_CI: '1',
  FITALPRO_USE_PRODUCTION_ROBOKASSA_BRIDGE: '1'
};
const productionBridgeDb = new MockD1();
const productionBridgeEnv = {
  DB: productionBridgeDb,
  ROBOKASSA_IS_TEST: '0',
  FITALPRO_PREVIEW_CI: '1', // A leaked Preview flag must not disable canonical Production bridge routes.
  ROBOKASSA_TEST_ACCESS_KEY: bridgeKey,
  ROBOKASSA_MERCHANT_LOGIN: 'fitalpro',
  ROBOKASSA_TEST_PASSWORD1: 'bridge-password-1',
  ROBOKASSA_TEST_PASSWORD2: password2
};
const bridgeFields = { OutSum: '990.00', InvId: '42', Shp_ref: order.client_ref };
bridgeFields.SignatureValue = robokassaResultSignature(
  bridgeFields.OutSum, bridgeFields.InvId, password2, bridgeFields
);
const bridgeRequest = () => new Request('https://red-waterfall-2af8.vladimirdemenin5.workers.dev/webhooks/robokassa', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(bridgeFields)
});
const originalFetch = globalThis.fetch;
let callbackBridgeCalls = 0;
let productionBridgeCalls = 0;
globalThis.fetch = async (input, init) => {
  const target = String(input);
  if (target === 'https://fix-robokassa-preview-bridge-diagnostics-red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-callback') {
    callbackBridgeCalls++;
    return worker.fetch(new Request(input, init), previewBridgeEnv);
  }
  if (target === 'https://red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-bridge') {
    productionBridgeCalls++;
    return worker.fetch(new Request(input, init), productionBridgeEnv);
  }
  throw new Error('Unexpected test bridge destination: ' + target);
};
try {
  const checkoutAuthRequest = () => new Request('https://fitalpro.test/api/checkout-test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Fital-Test-Key': bridgeKey },
    body: '{}'
  });
  const paymentCountBeforeBridgeCheck = previewBridgeDb.payments.size;
  const subscriptionCountBeforeBridgeCheck = previewBridgeDb.subscriptions.size;
  const bridgeCheck = await worker.fetch(new Request('https://fitalpro.test/api/checkout-test/bridge-check', {
    method: 'POST',
    headers: { 'X-Fital-Test-Key': bridgeKey }
  }), previewBridgeEnv);
  assert.equal(bridgeCheck.status, 200);
  const bridgeCheckPayload = await bridgeCheck.json();
  assert.equal(bridgeCheckPayload.ok, true);
  assert.equal(bridgeCheckPayload.checkout_signing, true,
    'preflight must prove Production can sign a Robokassa test checkout');
  assert.equal(bridgeCheckPayload.result_signing, true,
    'preflight must prove Production can sign a Robokassa ResultURL');
  assert.equal(bridgeCheckPayload.payment_created, false);
  assert.equal(bridgeCheckPayload.ai_called, false);
  assert.equal(bridgeCheckPayload.d1_written, false);
  assert.equal(previewBridgeDb.payments.size, paymentCountBeforeBridgeCheck);
  assert.equal(previewBridgeDb.subscriptions.size, subscriptionCountBeforeBridgeCheck);

  // The deployed Preview must use its service binding, not global fetch, to
  // reach the existing Production Worker on workers.dev.
  let serviceBindingCalls = 0;
  const serviceBindingEnv = {
    ...previewBridgeEnv,
    PRODUCTION_ROBOKASSA_BRIDGE: {
      fetch: async request => {
        serviceBindingCalls++;
        return worker.fetch(request, productionBridgeEnv);
      }
    }
  };
  const serviceBindingCheck = await worker.fetch(new Request(
    'https://fitalpro.test/api/checkout-test/bridge-check', {
      method: 'POST', headers: { 'X-Fital-Test-Key': bridgeKey }
    }
  ), serviceBindingEnv);
  assert.equal(serviceBindingCheck.status, 200);
  assert.equal((await serviceBindingCheck.json()).ok, true);
  assert.equal(serviceBindingCalls, 3,
    'Preview service binding must reach Production for authorize, checkout signature and ResultURL signature');

  const transportOnlyCheck = await worker.fetch(new Request(
    'https://fitalpro.test/api/checkout-test/bridge-check', { method: 'POST' }
  ), serviceBindingEnv);
  assert.equal(transportOnlyCheck.status, 200);
  const transportOnlyPayload = await transportOnlyCheck.json();
  assert.equal(transportOnlyPayload.bridge, 'reachable');
  assert.equal(transportOnlyPayload.authentication, 'challenge_received');
  assert.equal(serviceBindingCalls, 4,
    'unauthenticated transport probe must reach Production and receive its expected 401 challenge');

  const wrongMethodBridgeCheck = await worker.fetch(new Request(
    'https://fitalpro.test/api/checkout-test/bridge-check', { method: 'GET' }
  ), previewBridgeEnv);
  assert.equal(wrongMethodBridgeCheck.status, 405);
  assert.equal((await wrongMethodBridgeCheck.json()).code, 'bridge_wrong_method');

  const missingBridgeCheckKey = await worker.fetch(new Request(
    'https://fitalpro.test/api/checkout-test/bridge-check', { method: 'POST' }
  ), serviceBindingEnv);
  assert.equal(missingBridgeCheckKey.status, 200);
  assert.equal((await missingBridgeCheckKey.json()).bridge, 'reachable');
  assert.equal(serviceBindingCalls, 5);

  const unconfiguredBridgeCheck = await worker.fetch(new Request(
    'https://fitalpro.test/api/checkout-test/bridge-check', {
      method: 'POST', headers: { 'X-Fital-Test-Key': bridgeKey }
    }
  ), { DB: previewBridgeDb, FITALPRO_PREVIEW_CI: '1' });
  assert.equal(unconfiguredBridgeCheck.status, 503);
  assert.equal((await unconfiguredBridgeCheck.json()).code, 'preview_bridge_not_configured');

  const configuredBridgeKey = productionBridgeEnv.ROBOKASSA_TEST_ACCESS_KEY;
  productionBridgeEnv.ROBOKASSA_TEST_ACCESS_KEY = 'different-key';
  const mismatchedBridgeKey = await worker.fetch(checkoutAuthRequest(), previewBridgeEnv);
  assert.equal(mismatchedBridgeKey.status, 401);
  assert.match((await mismatchedBridgeKey.json()).error, /отклонил ключ/i);
  productionBridgeEnv.ROBOKASSA_TEST_ACCESS_KEY = configuredBridgeKey;
  const previewModeBridgeResponse = await worker.fetch(new Request(
    'https://red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-bridge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bridgeKey },
      body: JSON.stringify({ action: 'authorize' })
    }
  ), { ...productionBridgeEnv, ROBOKASSA_IS_TEST: '1' });
  assert.equal(previewModeBridgeResponse.status, 503,
    'the signing bridge must clearly report that the Worker is not in Production mode');
  assert.equal((await previewModeBridgeResponse.json()).code, 'bridge_not_production');

  const wrongMethodProductionBridge = await worker.fetch(new Request(
    'https://red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-bridge',
    { method: 'GET' }
  ), productionBridgeEnv);
  assert.equal(wrongMethodProductionBridge.status, 405);
  assert.equal((await wrongMethodProductionBridge.json()).code, 'bridge_wrong_method');

  const missingSecretResponse = await worker.fetch(new Request(
    'https://red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-bridge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bridgeKey },
      body: JSON.stringify({ action: 'authorize' })
    }
  ), { ...productionBridgeEnv, ROBOKASSA_TEST_ACCESS_KEY: '' });
  assert.equal(missingSecretResponse.status, 503);
  assert.equal((await missingSecretResponse.json()).code, 'bridge_secret_missing');

  const mockedFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({ ok: false, code: 'bridge_secret_missing' }),
    { status: 503, headers: { 'content-type': 'application/json' } }
  );
  const missingBridgeKey = await worker.fetch(checkoutAuthRequest(), previewBridgeEnv);
  assert.equal(missingBridgeKey.status, 503);
  assert.match((await missingBridgeKey.json()).error, /отсутствует секрет/i);
  globalThis.fetch = async () => { throw new Error('simulated bridge network outage'); };
  const unavailableBridge = await worker.fetch(checkoutAuthRequest(), previewBridgeEnv);
  assert.equal(unavailableBridge.status, 503);
  assert.match((await unavailableBridge.json()).error, /не удалось связаться/i);
  globalThis.fetch = async () => new Response('Cloudflare route not found', {
    status: 404, headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  const missingRouteBridge = await worker.fetch(checkoutAuthRequest(), previewBridgeEnv);
  assert.equal(missingRouteBridge.status, 503);
  const missingRoutePayload = await missingRouteBridge.json();
  assert.match(missingRoutePayload.error, /не ответ Worker в JSON.*HTTP 404/i,
    'Preview must identify a non-JSON edge 404 without exposing its body');
  assert.doesNotMatch(missingRoutePayload.error, /Cloudflare route not found/i,
    'untrusted edge response bodies must not be exposed to the browser');
  globalThis.fetch = mockedFetch;

  // Ignore the deliberate failed-key diagnostic request above. Count only
  // Production bridge calls made while processing the signed ResultURL.
  productionBridgeCalls = 0;
  const bridged = await worker.fetch(bridgeRequest(), productionBridgeEnv);
  assert.equal(bridged.status, 200);
  assert.equal(await bridged.text(), 'OK42');
  assert.equal(callbackBridgeCalls, 1);
  assert.equal(productionBridgeCalls, 1, 'Preview must authenticate the forwarded callback with Production');
  assert.equal(previewBridgeDb.orders.get(42).status, 'paid');
  assert.equal(previewBridgeDb.payments.size, 1);
  assert.equal(previewBridgeDb.subscriptions.size, 1);
  assert.equal(previewBridgeDb.profiles.size, 1);
  assert.equal(previewBridgeDb.plans.size, 1);
  assert.equal(productionBridgeDb.payments.size, 0,
    'test payment data must never be written to Production D1');
  assert.equal(productionBridgeDb.subscriptions.size, 0);

  const unauthorizedResponse = await worker.fetch(new Request(
    'https://fitalpro.test/internal/robokassa-test-callback',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(bridgeFields)
    }
  ), previewBridgeEnv);
  assert.equal(unauthorizedResponse.status, 404,
    'Preview bridge must reject requests without the Production test access key');

  const previewLiveOrderDb = new MockD1();
  previewLiveOrderDb.orders.set(42, { ...order, inv_id: 42, is_test: 0, status: 'pending' });
  const previewLiveOrderResponse = await worker.fetch(new Request(
    'https://fitalpro.test/internal/robokassa-test-callback',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Bearer ' + bridgeKey
      },
      body: new URLSearchParams(bridgeFields)
    }
  ), { ...previewBridgeEnv, DB: previewLiveOrderDb });
  assert.equal(previewLiveOrderResponse.status, 403,
    'an authenticated bridge callback must still reject a live order in Preview');
  assert.equal(previewLiveOrderDb.payments.size, 0);

  const invalidFields = { ...bridgeFields, SignatureValue: 'INVALID' };
  const invalidResponse = await worker.fetch(new Request('https://fitalpro.test/webhooks/robokassa', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(invalidFields)
  }), productionBridgeEnv);
  assert.equal(invalidResponse.status, 404,
    'an invalid test signature must not be forwarded or accepted');
  assert.equal(callbackBridgeCalls, 1, 'invalid signatures must not trigger a Preview request');

  const missingKeyEnv = { ...productionBridgeEnv, ROBOKASSA_TEST_ACCESS_KEY: '' };
  const missingKeyResponse = await worker.fetch(bridgeRequest(), missingKeyEnv);
  assert.equal(missingKeyResponse.status, 503,
    'valid test callbacks must fail closed if the bridge access key is not configured');
  assert.equal(productionBridgeDb.payments.size, 0);

  const bridgeClientRef = 'e'.repeat(32);
  const signerResponse = await worker.fetch(new Request(
    'https://red-waterfall-2af8.vladimirdemenin5.workers.dev/internal/robokassa-test-bridge',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bridgeKey },
      body: JSON.stringify({ action: 'sign_checkout', inv_id: 42, client_ref: bridgeClientRef, plan: 'Питание', amount: '990.00' })
    }
  ), productionBridgeEnv);
  assert.equal(signerResponse.status, 200);
  const signerPayload = await signerResponse.json();
  const signedUrl = new URL(signerPayload.confirmation_url);
  assert.equal(signedUrl.searchParams.get('IsTest'), '1');
  assert.equal(signedUrl.searchParams.get('MerchantLogin'), 'fitalpro');
  assert.equal(signedUrl.searchParams.get('OutSum'), '990.00');
  assert.equal(signedUrl.searchParams.get('Shp_ref'), bridgeClientRef);
  const expectedReceipt = encodeURIComponent(JSON.stringify({ items: [{
    name: 'Fital Pro — Питание, 7 дней', quantity: 1, sum: 990,
    payment_method: 'full_prepayment', payment_object: 'service', tax: 'none'
  }] }));
  assert.equal(signedUrl.searchParams.get('Receipt'), expectedReceipt);
  assert.equal(signedUrl.searchParams.get('Description'), 'Fital Pro — Питание, 7 дней');
  const expectedCheckoutSignature = createHash('md5').update([
    'fitalpro', '990.00', '42', expectedReceipt, 'bridge-password-1', 'Shp_ref=' + bridgeClientRef
  ].join(':'), 'utf8').digest('hex').toUpperCase();
  assert.equal(signedUrl.searchParams.get('SignatureValue'), expectedCheckoutSignature,
    'Production bridge must sign the exact tariff amount, encoded Receipt and Shp_ref with test Password #1');

  const buyerReturnFields = {
    OutSum: '990.00', InvId: '42', Shp_ref: bridgeClientRef
  };
  buyerReturnFields.SignatureValue = robokassaResultSignature(
    buyerReturnFields.OutSum, buyerReturnFields.InvId, 'bridge-password-1', buyerReturnFields
  );
  const buyerReturnUrl = new URL('https://red-waterfall-2af8.vladimirdemenin5.workers.dev/');
  for (const [key, value] of Object.entries(buyerReturnFields)) buyerReturnUrl.searchParams.set(key, value);
  const buyerReturn = await worker.fetch(new Request(buyerReturnUrl, { method: 'GET' }), productionBridgeEnv);
  assert.equal(buyerReturn.status, 303);
  const previewReturn = new URL(buyerReturn.headers.get('location'));
  assert.equal(previewReturn.hostname, 'fix-robokassa-preview-bridge-diagnostics-red-waterfall-2af8.vladimirdemenin5.workers.dev');
  assert.equal(previewReturn.pathname, '/');
  assert.equal(previewReturn.searchParams.get('payment'), 'success');
  assert.equal(previewReturn.searchParams.get('payment'), 'success');
  assert.equal(previewReturn.searchParams.get('id'), '42');
  assert.equal(previewReturn.searchParams.get('ref'), bridgeClientRef,
    'Production browser return must forward the signed Shp_ref to Preview for access recovery');

  // Robokassa may post the browser return to SuccessURL. A test order lives
  // only in Preview D1, so Production must validate Password #1 and redirect
  // to Preview before attempting a Production D1 lookup.
  const buyerReturnPost = await worker.fetch(new Request('https://red-waterfall-2af8.vladimirdemenin5.workers.dev/', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(buyerReturnFields)
  }), productionBridgeEnv);
  assert.equal(buyerReturnPost.status, 303);
  const previewPostReturn = new URL(buyerReturnPost.headers.get('location'));
  assert.equal(previewPostReturn.hostname, 'fix-robokassa-preview-bridge-diagnostics-red-waterfall-2af8.vladimirdemenin5.workers.dev');
  assert.equal(previewPostReturn.pathname, '/');
  assert.equal(previewPostReturn.searchParams.get('payment'), 'success');
  assert.equal(previewPostReturn.searchParams.get('id'), '42');
  assert.equal(previewPostReturn.searchParams.get('ref'), bridgeClientRef,
    'Production POST browser return must forward the signed Shp_ref to Preview for access recovery');
} finally {
  globalThis.fetch = originalFetch;
}

// A live Password #2 callback must continue through the existing local
// Production webhook and must not be forwarded to Preview.
const bridgeLiveDb = new MockD1();
bridgeLiveDb.orders.set(42, { ...order, inv_id: 42, is_test: 0, status: 'pending' });
const bridgeLiveEnv = {
  DB: bridgeLiveDb,
  ROBOKASSA_IS_TEST: '0',
  ROBOKASSA_PASSWORD2: livePassword2,
  ROBOKASSA_TEST_PASSWORD2: password2,
  ROBOKASSA_TEST_ACCESS_KEY: bridgeKey
};
const liveBridgeFields = { OutSum: '990.00', InvId: '42', Shp_ref: order.client_ref };
liveBridgeFields.SignatureValue = robokassaResultSignature(
  liveBridgeFields.OutSum, liveBridgeFields.InvId, livePassword2, liveBridgeFields
);
const liveBridgeResponse = await worker.fetch(new Request('https://fitalpro.test/webhooks/robokassa', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(liveBridgeFields)
}), bridgeLiveEnv);
assert.equal(liveBridgeResponse.status, 200);
assert.equal(await liveBridgeResponse.text(), 'OK42');
assert.equal(bridgeLiveDb.payments.size, 1);
assert.ok(bridgeLiveDb.payments.has('robokassa-42'));
assert.equal(callbackBridgeCalls, 1, 'live payment callbacks must never be forwarded to Preview');

console.log('PASS: full test checkout -> signed test notification -> active access -> personal cabinet flow');

