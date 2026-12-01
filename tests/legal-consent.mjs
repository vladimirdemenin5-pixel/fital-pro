import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const html = read('public/index.html');
const app = read('public/app.js');
const worker = read('_worker.js');
const schema = read('migrations/0001_init.sql');
const premiumSchema = read('migrations/0002_premium_reviews.sql');
const offer = read('public/oferta.html');
const robokassaTest = read('public/robokassa-test.html');

for (const name of ['pd_consent', 'offer_accepted']) {
  assert.match(html, new RegExp('name="' + name + '"[^>]*required'));
  assert.ok(app.includes(name + ": fields.get('" + name + "') === 'on'"));
  assert.ok(worker.includes('accepted(body?.' + name + ')'));
}
for (const page of ['oferta.html', 'privacy.html', 'delivery-refund.html', 'requisites.html']) {
  const content = read('public/' + page);
  assert.match(content, /<html lang="ru">/);
  assert.match(content, /Fital Pro/);
}
assert.ok(html.includes('href="/oferta.html"'));
assert.ok(html.includes('href="/privacy.html"'));
assert.ok(html.includes('Groq API (GPT-OSS 20B)') && html.includes('Cloudflare Workers AI') && html.includes('Qwen 3.8 из цепочки генерации планов исключён'), 'the questionnaire must disclose Groq and the current Cloudflare fallback models before consent');
assert.ok(read('public/privacy.html').includes('Cloudflare Workers AI') && read('public/privacy.html').includes('Groq') && read('public/privacy.html').includes('GPT-OSS 20B'), 'the privacy policy must identify the configured Groq provider and Cloudflare fallback model family');
assert.ok(read('public/privacy.html').includes('Редакция от 23 ноября 2026 года.'), 'the privacy policy revision date must match the updated provider disclosure');
assert.ok(read('public/privacy.html').includes('если в существующем Worker настроен серверный секрет GROQ_API_KEY') && read('public/privacy.html').includes('Модель Qwen 3.8 в текущей цепочке генерации планов не используется.'), 'the privacy policy must disclose conditional Groq routing and the removed Qwen plan model');
assert.match(robokassaTest, /id="age" type="number" min="18" max="90"/,
  'the Robokassa test form must match the server-side adult-only age limit');
assert.ok(worker.includes('pd_consent_at'));
assert.ok(worker.includes('pd_policy_version'));
assert.ok(worker.includes('offer_accepted_at'));
assert.ok(worker.includes('HttpOnly; Secure; SameSite=Lax'));
assert.ok(worker.includes("const checkoutCookieName = 'fitalpro_checkout_' + order.client_ref"), 'payment status must select the cookie belonging to the requested order');
assert.ok(worker.includes("checkoutCookies.find(item => item.startsWith(checkoutCookieName + '='))"), 'payment status must parse the matching per-order cookie');
assert.ok(worker.includes("fitalpro_checkout_\u0024{clientRef}=\u0024{clientRef}"), 'checkout must set a distinct cookie for each order');
assert.ok(worker.includes('checkoutCookie !== order.client_ref'));
assert.ok(app.includes('function invalidateCheckout(showMessage = true) {'), 'editing the questionnaire must invalidate an earlier checkout');
const invalidationStart = app.indexOf('function invalidateCheckout(showMessage = true) {');
const invalidationEnd = app.indexOf('\n}\n\nfunction choosePlan', invalidationStart);
const invalidationSource = app.slice(invalidationStart, invalidationEnd);
assert.ok(invalidationSource.includes('intakeRevision++;') && invalidationSource.includes('checkoutData = null;') && invalidationSource.includes("$('#planPreview').classList.add('is-hidden')"), 'stale preview and payment URL must be cleared when the form changes');
assert.ok(app.includes("['input', 'change'].forEach(function (eventName)"), 'both typing and select changes must invalidate the checkout');
assert.ok(app.includes('if (requestRevision !== intakeRevision || requestPlan !== selectedPlan)'), 'a late AI response for an outdated questionnaire or tariff must be discarded');
assert.ok(app.includes("let requestRevision = invalidateCheckout(false);") || app.includes("const requestRevision = invalidateCheckout(false);"), 'creating a replacement plan must invalidate the prior payment request first');
assert.ok(app.includes("if (!checkoutData || !checkoutData.confirmation_url)"), 'payment must not proceed without a current checkout result');
assert.ok(worker.includes('order.status === \'paid\' && subscription?.status === \'active\''));
assert.ok(worker.includes('INNER JOIN profiles p ON p.access_token=s.access_token'));
assert.ok(worker.includes('INNER JOIN weekly_plans w ON w.access_token=s.access_token'));
assert.ok(worker.includes('s.expires_at>?)'));
assert.ok(worker.includes("'ROBOKASSA_TEST_PASSWORD' + number"));
assert.ok(worker.includes("env.ROBOKASSA_IS_TEST === '1'"));
assert.ok(worker.includes('const password1 = robokassaPassword(env, 1, testMode)'));
assert.ok(worker.includes('ROBOKASSA_TEST_ACCESS_KEY'));
assert.ok(worker.includes("url.pathname === '/api/checkout-test'"));
assert.ok(worker.includes('is_test INTEGER NOT NULL DEFAULT 0'));
assert.ok(worker.includes('const password2 = robokassaPassword(env, 2, testMode)'));
assert.ok(worker.includes("const paymentId = 'robokassa-' + (testMode ? 'test-' : '') + invId"));
assert.ok(worker.includes("params.set('SuccessUrl2', successUrl.toString())"), 'Robokassa success return must use the documented SuccessUrl2 parameter');
assert.ok(worker.includes("params.set('SuccessUrl2Method', 'GET')"), 'Robokassa success return method must be explicit');
assert.ok(worker.includes("params.set('FailUrl2', failUrl.toString())"), 'Robokassa failed-payment return must use the documented FailUrl2 parameter');
assert.ok(worker.includes("params.set('FailUrl2Method', 'GET')"), 'Robokassa failed-payment return method must be explicit');
assert.ok(worker.includes("successUrl.searchParams.set('ref', clientRef)"), 'successful return must carry the order reference for activation polling');
assert.ok(worker.includes("successUrl.searchParams.set('payment', 'success')"), 'successful return must be distinguishable from a failed payment');
assert.ok(worker.includes('buildRobokassaPaymentSignature({'), 'checkout must use the tested Robokassa payment signature helper');
assert.ok(worker.includes('setRobokassaReceiptParameter(params, receiptJson)') &&
  worker.includes('receipt: receiptForSignature') &&
  worker.includes("payment_method: 'full_prepayment'") &&
  worker.includes("payment_object: 'service'") &&
  worker.includes("tax: 'none'"),
  'Robokassa checkout must sign and transmit the service receipt itemization required for NPD fiscalization');
assert.ok(!worker.includes("params.set('SuccessURL',"), 'legacy unrecognized success return parameter must not be sent');
assert.ok(!worker.includes("params.set('FailURL',"), 'legacy unrecognized fail return parameter must not be sent');

assert.match(schema, /client_ref TEXT NOT NULL UNIQUE/);
assert.match(schema, /payment_id TEXT NOT NULL UNIQUE/);
assert.match(schema, /access_token TEXT NOT NULL UNIQUE/);
assert.match(schema, /CREATE TABLE IF NOT EXISTS profiles/);
assert.match(schema, /CREATE TABLE IF NOT EXISTS weekly_plans/);
assert.ok(worker.includes('INSERT INTO payments'));
assert.ok(worker.includes('ON CONFLICT(payment_id) DO NOTHING'));
assert.ok(worker.includes('Commit payment, subscription, profile, full plan and paid status together.'));
assert.ok(worker.includes('await env.DB.batch(['), 'payment activation must be committed as one atomic D1 batch');
assert.ok(worker.includes('INSERT INTO profiles (access_token,profile_json,updated_at) SELECT access_token'));
assert.ok(worker.includes('INSERT INTO weekly_plans (id,access_token,plan_json,created_at,updated_at) SELECT s.access_token'));
assert.ok(worker.includes('EXISTS (SELECT 1 FROM profiles p JOIN subscriptions s'));
assert.ok(worker.includes('EXISTS (SELECT 1 FROM weekly_plans w JOIN subscriptions s'));
assert.ok(worker.includes("UPDATE pending_orders SET status='paid'"));
assert.ok(worker.includes('INNER JOIN profiles p'));
assert.ok(worker.includes('INNER JOIN weekly_plans w'));
assert.ok(worker.includes("if (!['PRO', 'Premium'].includes(sub.plan)) return json({ error: 'Дневник прогресса доступен на тарифах PRO и Premium.' }, 403)"));
assert.ok(worker.includes("if (!['PRO', 'Premium'].includes(sub.plan)) return json({ error: 'ИИ-консультант доступен на тарифах PRO и Premium.' }, 403)"));
assert.ok(app.includes("const advancedFeatures = ['PRO', 'Premium'].includes(subscription.plan)"));
assert.ok(app.includes("$('#progressTool').classList.toggle('is-hidden', !advancedFeatures)"));
assert.ok(app.includes("$('#chatTool').classList.toggle('is-hidden', !advancedFeatures)"));
assert.ok(html.includes('id="progressTool"'));
assert.ok(html.includes('id="chatTool"'));
assert.ok(worker.includes('trainingDay: includesTraining && isScheduledTrainingDay(startDay + index, profile.days)'), 'training-day flag must be derived from the server-owned absolute schedule, not the AI response');
assert.ok(worker.includes("JSON.stringify({ ...profile, name: 'Клиент' })"), 'AI providers must not receive the customer name');
assert.ok(worker.includes("max_completion_tokens: 6200"), 'GLM/Gemma plan requests must use the documented max_completion_tokens field and the bounded 6200-token plan output limit');
assert.ok(worker.includes("...(env.AI ? ['@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.1-8b-instruct-fast', MODEL] : [])"),
  'the general AI chat must retain the supported Cloudflare GLM, Llama and Gemma fallback order when the binding is present');
assert.ok(worker.includes("...(clean(env.GROQ_API_KEY, 300) ? ['groq:openai/gpt-oss-20b'] : [])"),
  'the general AI chat must support the optional Groq GPT-OSS provider without exposing its key to the browser');
assert.ok(worker.includes("response_format: { type: 'json_object' }"));
assert.ok(worker.includes("chat_template_kwargs: { enable_thinking: false }"));
assert.ok(!worker.includes("max_tokens: 4500"));
assert.ok(worker.includes("'Питание': { amount: '990.00'"));
assert.ok(worker.includes("'PRO': { amount: '1990.00'"));
assert.ok(worker.includes("'Premium': { amount: '3990.00'"));
assert.ok(worker.includes("const includesTraining = planKey !== 'Питание'"));
assert.ok(worker.includes('plan: planKey,'));
assert.ok(worker.includes('planLabel: PLANS[planKey].label,'));
assert.ok(worker.includes("INSERT INTO pending_orders (client_ref,plan,amount,customer_contact,profile_json,plan_json"));
assert.ok(worker.includes('async function saveMemberPlan(env, accessToken, profile, plan)'), 'profile updates must retain the shared atomic profile/plan persistence helper');
assert.ok(worker.includes("SELECT plan_json FROM weekly_plans WHERE access_token=?"));

assert.ok(worker.includes('function isScheduledTrainingDay(absoluteDay, weeklyTarget)'), 'training cadence must be calculated consistently across all plan chunks');
assert.ok(worker.includes('isScheduledTrainingDay(absoluteDay, profile.days)'), 'each chunk prompt must receive its exact server-calculated daily schedule');
assert.ok(worker.includes('РАСПИСАНИЕ ЗАДАНО СЕРВЕРОМ И НЕ ПОДЛЕЖИТ ИЗМЕНЕНИЮ'), 'the AI prompt must clearly state that the server owns the workout schedule');
assert.ok(worker.includes("return 'День ' + absoluteDay + ': trainingDay='"), 'the AI prompt must list the exact server-calculated training or recovery status for every day');
assert.ok(worker.includes('parsed.week.length !== menuDays'), 'AI generation must validate the tariff menu duration');
assert.ok(worker.includes('function extractAiText(result)'));
assert.ok(worker.includes("result?.choices?.[0]?.message?.content"));
assert.ok(worker.includes("messages,"));
assert.ok(worker.includes("'@cf/zai-org/glm-4.7-flash'"));
assert.ok(worker.includes('runPlanModel(env, prompt, profile, planKey, chunkDays, offset + 1, preferredGroqModel, providerState)'));
assert.ok(worker.includes('normalizeAndValidatePlanWeek(parsed, profile, planKey, chunkDays, targets, offset + 1)'), 'the server must validate every chunk using its absolute start day and calculated nutrition targets');
assert.ok(worker.includes('day.trainingDay === isScheduledTrainingDay(startDay + index, profile.days)'), 'training schedule must be checked by the server across chunk boundaries');
assert.ok(worker.includes('function buildShoppingList(week)'), 'shopping quantities must be derived from exact ingredients in the saved plan');
assert.ok(worker.includes('calculateDayNutrition(day)'), 'daily calories, protein, fat and carbohydrates must be calculated from ingredient weights');
assert.ok(worker.includes('values.every(value => Number.isFinite(value) && value >= 0)') &&
  worker.includes('nutrition.calories >= targets.calories * 0.90') &&
  worker.includes('nutrition.calories <= targets.calories * 1.10'),
  'daily calories must stay within ±10%, while all macro values remain finite and nonnegative without strict target ranges');
assert.ok(worker.includes('profile.age < 18'), 'adult nutrition calculations must reject minors');

assert.ok(worker.includes("Не удалось пересобрать план. Сохранённая программа не изменена."));
assert.ok(worker.includes('РАСПИСАНИЕ ЗАДАНО СЕРВЕРОМ И НЕ ПОДЛЕЖИТ ИЗМЕНЕНИЮ') && worker.includes("return 'День ' + absoluteDay + ': trainingDay='"), 'the model prompt must enforce the server-calculated training cadence for every day');
assert.ok(app.includes("day.trainingDay ? 'Тренировка' : 'Отдых и активность'"));
const chatStart = worker.indexOf('async function chat(request, env) {');
const leadStart = worker.indexOf('async function lead(request, env) {', chatStart);
assert.ok(chatStart >= 0 && leadStart > chatStart, 'AI chat handler must exist');
const chatSource = worker.slice(chatStart, leadStart);
assert.ok(chatSource.includes("'SELECT plan_json FROM weekly_plans WHERE access_token=?'"), 'AI consultant must load the member saved plan');
assert.ok(chatSource.includes("'Сохранённый план клиента (JSON): ' + plan"), 'AI consultant prompt must include the saved weekly plan');
assert.equal(worker.split('clean(planRow.plan_json, 100000)').length - 1, 2, 'AI chat and Premium review must receive the complete saved plan');
assert.ok(chatSource.includes('сначала опирайся на сохранённый план'), 'AI consultant must prioritize the actual plan for substitutions and workouts');
assert.ok(chatSource.includes('reply = await runAiTextWithFallback(env,'), 'AI consultant must use the primary and existing fallback model');
assert.ok(chatSource.includes('buildLocalPlanChatReply(message, savedPlan)') && chatSource.includes("replyMode = 'saved-plan'"),
  'AI provider failures must fall back to an honest response based on the saved member plan');


assert.ok(worker.includes("memberRateLimit(env, sub.access_token, 'profile-update', 5, 3600000)"), 'AI profile regeneration must be limited per active subscription');
assert.ok(worker.includes("async function premiumReviewApi(request, env)"), 'Premium weekly review API must exist');
assert.ok(worker.includes("buildLocalPremiumDiaryReview(stats, progress)"), 'Premium must return a factual diary summary when the generative provider is unavailable');
assert.ok(worker.includes("reviewMode: parsed.reviewMode || reviewMode"), 'Premium review must disclose whether it is an AI review or a factual diary summary');
assert.ok(worker.includes("buildLocalPlanChatReply(message, savedPlan)"), 'member consultant must answer from the saved plan when the AI provider is unavailable');
assert.ok(worker.includes("const planJson = planRow ? clean(planRow.plan_json, 100000) : ''"), 'member consultant must load the complete 30-day Premium plan without truncating the saved data');
assert.ok(worker.includes("sub.plan !== 'Premium'"), 'Premium review must be restricted to Premium');
assert.ok(worker.includes("CREATE TABLE IF NOT EXISTS premium_reviews"), 'Premium review history must persist in D1');
assert.ok(premiumSchema.includes('UNIQUE(access_token, period_start)'), 'Premium review migration must enforce one report per week');
assert.ok(worker.includes('stats,\n    disclaimer:'), 'Saved Premium review must retain its numeric diary summary');
assert.ok(worker.includes('messages: ['), 'Premium review must use the chat model message format');
assert.ok(worker.includes("UNIQUE(access_token, period_start)"), 'Only one review may be saved per member per week');
assert.ok(worker.includes("progress.length < 2"), 'Weekly review requires at least two diary entries');
assert.ok(worker.includes('progressEntries >= 2'), 'Review button readiness must be based on weekly diary records');
assert.ok(worker.includes("url.pathname === '/api/premium/review'"), 'Premium review route must be registered');
assert.ok(worker.includes("SELECT plan_json FROM weekly_plans WHERE access_token=?"), 'Premium review must use the saved personal plan');
assert.ok(app.includes("$('#premiumReviewTool').classList.toggle('is-hidden', !premiumFeatures)"));
assert.ok(app.includes("api('/api/premium/review')"));
assert.ok(html.includes('id="premiumReviewTool"'));
assert.ok(html.includes('Еженедельный разбор дневника'));
assert.ok(html.includes('фактическую сводку по сохранённым записям без ИИ'));
assert.ok(offer.includes('автоматизированный разбор дневника'));
assert.ok(offer.includes('фактическую сводку по сохранённым отметкам'));

console.log('PASS: legal/payment protections, AI plans, and Premium weekly review');
