import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, ROLE_ACCOUNTANT_PERMISSIONS, ROLE_EMPLOYEE_PERMISSIONS, ROLE_OTHERS_PERMISSIONS,
} from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { createInstallmentSale, day, prisma, type SaleFixture } from '../helpers/fixtures';

/**
 * CP — Sales inside customer responses follow the same rule as the sales list:
 * without "see real sales" a self-finance sale is a cash sale, and nothing else
 * in the response says otherwise. What the shop paid needs its own permission.
 */
describe('CP. Sale details in customer responses', () => {
  let app: FastifyInstance;
  let slug: string;
  let sale: SaleFixture;
  let cashId: string;
  let nbfcId: string;
  let guarantorId: string;

  const HISTORY = 'customers.view_purchase_history';
  const COST = 'sales.section.purchase_price';
  const SECRET_WORDS = [
    'self_finance', 'interestRate', 'penalRate', 'penaltyPerDay', 'fileCharge', 'effectiveMonthlyRate', 'totalFinancedAmount',
    'numInstallments', 'emiAmount', 'installmentSchedule', 'uarantor', 'EMI', 'purchasePrice', 'purchaseGstAmount',
  ];

  const tokens = new Map<string, string>();
  const get = (who: string, url: string) =>
    app.inject({ method: 'GET', url, headers: { 'x-tenant-slug': slug, authorization: `Bearer ${tokens.get(who)}` } });
  const data = async (who: string, url: string) => {
    const res = await get(who, url);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data;
  };
  const detail = (id = sale.customerId) => `/api/v1/customers/${id}`;

  async function addUser(name: string, permissions: string[]) {
    const role = await prisma.role.create({ data: { tenantId: sale.tenantId, code: name, name } });
    const rows = await prisma.permission.findMany({ where: { key: { in: permissions } }, select: { id: true } });
    await prisma.rolePermission.createMany({ data: rows.map((p) => ({ tenantId: sale.tenantId, roleId: role.id, permissionId: p.id })) });
    const user = await prisma.user.create({
      data: { tenantId: sale.tenantId, username: `${name}-${slug}`, passwordHash: 'x', fullName: name, phone: '9999999999', role: 'others', roleId: role.id },
    });
    await prisma.userShop.create({ data: { tenantId: sale.tenantId, userId: user.id, shopId: sale.shopId, isPrimary: true } });
    tokens.set(name, app.jwt.sign({ userId: user.id, username: user.username, role: 'others', tenantId: sale.tenantId, shopId: sale.shopId, isMobileOnly: false }));
  }

  async function addSale(saleType: 'full_payment' | 'company_finance', saleNumber: string) {
    const { categoryId } = await prisma.product.findFirstOrThrow({ where: { tenantId: sale.tenantId } });
    const product = await prisma.product.create({
      data: { tenantId: sale.tenantId, shopId: sale.shopId, categoryId, brand: 'LG', modelNumber: saleNumber, mrp: 20000, sellingPrice: 19000, purchasePrice: 15000, status: 'sold' },
    });
    const finance = saleType === 'company_finance'
      ? await prisma.financeCompany.upsert({ where: { code: 'BAJAJ' }, update: {}, create: { name: 'Bajaj Finance', code: 'BAJAJ' } })
      : null;
    const row = await prisma.saleRecord.create({
      data: {
        tenantId: sale.tenantId, shopId: sale.shopId, productId: product.id, customerId: sale.customerId, saleNumber, ledgerNumber: saleNumber,
        saleDate: day('2026-09-01'), saleType, mrp: 20000, sellingPrice: 19000, netAmount: 19000, totalAmount: 19000, gstRate: 18,
        purchasePrice: 15000, purchaseGstAmount: 2288, paymentMode: 'upi', createdBy: sale.userId,
        ...(finance ? { financeCompanyId: finance.id, financedAmount: 15000, downPayment: 4000 } : {}),
      },
    });
    return row.id;
  }

  beforeAll(async () => {
    app = await buildApp();
    await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });

    sale = await createInstallmentSale({ emis: [{ due: '2026-09-04', amount: 3000 }, { due: '2026-12-04', amount: 3000 }], totalInterest: 600 });
    slug = `cp-${randomUUID().slice(0, 8)}`;
    const plan = await prisma.plan.create({ data: { code: slug, name: 'All features' } });
    await prisma.planFeature.createMany({ data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })) });
    await prisma.tenant.update({ where: { id: sale.tenantId }, data: { slug, planId: plan.id } });

    const guarantor = await prisma.customer.create({
      data: { tenantId: sale.tenantId, shopId: sale.shopId, customerCode: 'G-1', name: 'Ramesh Lal', phone: '9876500001', isGuarantor: true },
    });
    guarantorId = guarantor.id;
    await prisma.customer.update({ where: { id: sale.customerId }, data: { guarantorId } });
    const real = await prisma.saleRecord.update({
      where: { id: sale.saleId },
      data: {
        interestRate: 2, fileCharge: 300, penaltyPerDay: 5, effectiveMonthlyRate: 2.5, totalFinancedAmount: 5400, numInstallments: 2, emiAmount: 3000,
        downPayment: 1000, purchasePrice: 30000, purchaseGstAmount: 4576, guarantorId, notes: 'EMI 2 months, guarantor Ramesh',
      },
    });
    await prisma.saleRecordSanitized.create({
      data: {
        tenantId: sale.tenantId, id: real.id, saleNumber: real.saleNumber, ledgerNumber: real.ledgerNumber, shopId: real.shopId,
        productId: real.productId, customerId: real.customerId, saleDate: real.saleDate,
        sellingPrice: real.sellingPrice, totalAmount: real.sellingPrice, createdBy: real.createdBy,
      },
    });
    cashId = await addSale('full_payment', 'CP-CASH');
    nbfcId = await addSale('company_finance', 'CP-NBFC');

    await addUser('staff', ROLE_OTHERS_PERMISSIONS);
    await addUser('staffWithHistory', [...ROLE_OTHERS_PERMISSIONS, HISTORY]);
    await addUser('collector', [...ROLE_EMPLOYEE_PERMISSIONS, 'customers.list', HISTORY]);
    // Sales screens without either "see real" or "see sanitized", plus installments.
    await addUser('salesNoReal', ['customers.list', 'customers.detail', 'sales.list', 'sales.detail', 'installments.list', 'installments.detail']);
    await addUser('accountant', ROLE_ACCOUNTANT_PERMISSIONS);
    await addUser('realNoCost', ROLE_ACCOUNTANT_PERMISSIONS.filter((k) => k !== COST));
  });

  afterAll(async () => {
    await app.close();
  });

  const byId = (sales: Array<{ id: string }>, id: string) => sales.find((s) => s.id === id) as Record<string, unknown>;

  function expectRestricted(sales: Array<{ id: string }>) {
    expect(sales).toHaveLength(3);
    const selfFinance = byId(sales, sale.saleId);
    const cash = byId(sales, cashId);
    expect(selfFinance).toMatchObject({ saleType: 'full_payment', paymentMode: 'cash', notes: null, totalAmount: '38000' });
    expect(Object.keys(selfFinance).sort()).toEqual(Object.keys(cash).sort());
    expect(cash).toMatchObject({ saleType: 'full_payment', paymentMode: 'upi', product: { brand: 'LG', modelNumber: 'CP-CASH' } });
    // Bank/NBFC finance is not the shop's own EMI scheme: shown as it is, as in the sales list.
    expect(byId(sales, nbfcId)).toMatchObject({ saleType: 'company_finance', financedAmount: '15000' });
  }

  function expectNoSecrets(value: unknown) {
    const text = JSON.stringify(value);
    for (const word of SECRET_WORDS) expect(text, word).not.toContain(word);
  }

  it('CP1 staff opening a customer see a self-finance sale as a cash sale, without EMI terms or cost', async () => {
    const customer = await data('staff', detail());
    expectRestricted(customer.saleRecords);
    expectNoSecrets(customer);
  });

  it('CP2 the purchase history follows the same rule', async () => {
    const sales = await data('staffWithHistory', `${detail()}/sales`);
    expectRestricted(sales);
    expect(byId(sales, nbfcId)).toMatchObject({ financeCompany: { code: 'BAJAJ' } });
    expectNoSecrets(sales);
  });

  it('CP3 list, search and the register\'s customer lookup reveal nothing either', async () => {
    expectNoSecrets(await data('staff', '/api/v1/customers'));
    expectNoSecrets(await data('staff', '/api/v1/customers/search?query=Asha'));
    const guarantor = (await data('staff', '/api/v1/customer-search/customer-matches?mobile=9876500001'))[0];
    expect(guarantor).toMatchObject({ id: guarantorId });
    expect(guarantor).not.toHaveProperty('isGuarantor');
    expect((await data('accountant', '/api/v1/customer-search/customer-matches?mobile=9876500001'))[0]).toMatchObject({ isGuarantor: true });
  });

  it('CP4 the installment summaries are refused to anyone who sees sales only in the restricted view', async () => {
    for (const who of ['staff', 'staffWithHistory', 'salesNoReal']) {
      for (const summary of ['installment-history', 'reliability']) {
        expect((await get(who, `${detail()}/${summary}`)).statusCode, `${who} ${summary}`).toBe(403);
      }
    }
  });

  it('CP5 a collector (installments, no sales access) keeps the summaries but gets no sale terms or cost', async () => {
    expect(await data('collector', `${detail()}/reliability`)).toMatchObject({ totalOutstanding: 6000 });
    expect(await data('collector', `${detail()}/installment-history`)).toMatchObject({ totalSchedules: 1, totalInstallments: 2 });
    const customer = await data('collector', detail());
    expect(customer).toMatchObject({ name: 'Asha Verma', phone: '9876543210' });
    expectNoSecrets(customer);
    expectNoSecrets(await data('collector', `${detail()}/sales`));
  });

  it('CP6 users who may see real sales and cost still get everything', async () => {
    const terms = {
      saleType: 'self_finance', interestRate: '2', emiAmount: '3000', numInstallments: 2, guarantorId,
      purchasePrice: '30000', purchaseGstAmount: '4576', notes: 'EMI 2 months, guarantor Ramesh',
    };
    const customer = await data('accountant', detail());
    expect(customer.guarantor).toMatchObject({ id: guarantorId });
    expect(byId(customer.saleRecords, sale.saleId)).toMatchObject(terms);
    const sales = await data('accountant', `${detail()}/sales`);
    expect(byId(sales, sale.saleId)).toMatchObject({ ...terms, guarantor: { id: guarantorId }, installmentSchedule: { numInstallments: 2, totalPayable: '6000' } });
    expect((await get('accountant', `${detail()}/installment-history`)).statusCode).toBe(200);
  });

  it('CP7 cost and its GST need the cost permission, even for users who see real sales', async () => {
    for (const sales of [(await data('realNoCost', detail())).saleRecords, await data('realNoCost', `${detail()}/sales`)]) {
      const row = byId(sales, sale.saleId);
      expect(row).toMatchObject({ saleType: 'self_finance', interestRate: '2' });
      expect(row).not.toHaveProperty('purchasePrice');
      expect(row).not.toHaveProperty('purchaseGstAmount');
    }
  });

  it('CP8 writing the address differently does not get around the hidden fields', async () => {
    const customer = await data('staff', detail().replace('customers', '%63ustomers'));
    expectNoSecrets(customer);
  });
});
