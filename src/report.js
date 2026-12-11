import { readFile } from 'node:fs/promises';

const sampleOrdersFile = new URL('./sample-orders.json', import.meta.url);

export async function generateReport() {
  const orders = JSON.parse(await readFile(sampleOrdersFile, 'utf8'));
  const totalInPaise = orders.reduce((total, order) => total + order.totalInPaise, 0);

  return {
    orderCount: orders.length,
    totalInPaise,
    currency: 'INR',
  };
}
