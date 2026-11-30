const c = require('./casper-client.js');
const BASE = 'https://casper.picomicropay.nl';
const LINK = '9d006f21-f163-4bf1-8c1b-80ad8ec6eda8';
const ASK  = '614e3c5526f98ab3b708758f1063a61bbb4c5302e8311d1095f2ad300f729787';

(async () => {
  const endpoint = `/api/casper/content/${LINK}?deployHash=${ASK}`;
  console.log('1. asking what it costs ...');
  const q = await c.getQuote(BASE, endpoint);
  console.log('   price   :', q.quote.amountCspr, 'CSPR ($' + q.quote.priceUsd + ')');
  console.log('   needs   :', q.resource ? q.resource.params.join(', ') : '(no params)');

  console.log('2. paying from the agent wallet ...');
  const keys = c.loadKeys();
  const deployHash = await c.payQuote(keys, q.quote);
  console.log('   deploy  :', deployHash);

  console.log('3. retrying with proof, waiting for settlement ...');
  const content = await c.redeemContent(BASE, endpoint, deployHash);
  console.log('   answer  :', JSON.stringify(content.result ?? content, null, 2));
  console.log('\nexplorer:', `https://testnet.cspr.live/deploy/${deployHash}`);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
