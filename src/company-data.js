import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const dataFile = new URL('./company-records.json', import.meta.url);

export async function queryCompanyData(query) {
  const records = JSON.parse(await readFile(dataFile, 'utf8'));
  if (!Array.isArray(records)) throw new Error('Company records must be a JSON array.');

  const database = new DatabaseSync(':memory:');
  try {
    database.exec(`
      CREATE TABLE company_records (
        employee_id INTEGER NOT NULL UNIQUE,
        department TEXT NOT NULL,
        annual_salary INTEGER NOT NULL,
        revenue INTEGER NOT NULL,
        expenses INTEGER NOT NULL
      ) STRICT;
    `);

    const insertRecord = database.prepare(`
      INSERT INTO company_records (employee_id, department, annual_salary, revenue, expenses)
      VALUES (?, ?, ?, ?, ?)
    `);

    for (const { employeeId, department, annualSalary, revenue, expenses } of records) {
      insertRecord.run(employeeId, department, annualSalary, revenue, expenses);
    }

    return query(database);
  } finally {
    database.close();
  }
}

export function processCompanyData() {
  return queryCompanyData((database) => (
    database.prepare('SELECT COUNT(*) AS rowsProcessed FROM company_records').get()
  ));
}
