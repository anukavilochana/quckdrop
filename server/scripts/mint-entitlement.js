// Dev helper: node scripts/mint-entitlement.js [userId] [days]
import { mintEntitlement } from '../src/services/entitlement.js';

const [sub = 'dev-user', days = '30'] = process.argv.slice(2);
console.log(mintEntitlement({ sub, ttlSeconds: Number(days) * 86_400 }));
