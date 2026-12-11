import { queryCompanyData } from './company-data.js';

export function generateReport() {
  return queryCompanyData((database) => {
    const company = database.prepare(`
      SELECT
        COUNT(*) AS employeeCount,
        COALESCE(SUM(revenue), 0) AS totalRevenue,
        COALESCE(SUM(expenses), 0) AS totalExpenses,
        COALESCE(SUM(revenue - expenses), 0) AS totalProfit,
        ROUND(AVG(annual_salary), 2) AS averageSalary
      FROM company_records
    `).get();

    const departments = database.prepare(`
      SELECT
        department,
        COUNT(*) AS employeeCount,
        ROUND(AVG(annual_salary), 2) AS averageSalary,
        SUM(revenue - expenses) AS profit
      FROM company_records
      GROUP BY department
      ORDER BY department
    `).all();

    return { ...company, currency: 'INR', departments };
  });
}
