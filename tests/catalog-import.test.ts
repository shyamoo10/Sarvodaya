import { beforeEach, describe, expect, it } from 'vitest';
import { AccountType } from '@prisma/client';
import { API, api, auth, signUpOrLogin } from './helpers';
import { buildWorkbook, createCategoryFixture, loginAsAdmin, productData } from './catalog-helpers';
import { prisma } from '../src/lib/prisma';

let token: string;
let ids: Awaited<ReturnType<typeof createCategoryFixture>>;

beforeEach(async () => {
  ({ token } = await loginAsAdmin());
  ids = await createCategoryFixture();
});

const upload = (buffer: Buffer, filename = 'products.xlsx', bearer = token) =>
  api()
    .post(`${API}/admin/products/import`)
    .set(auth(bearer))
    .attach('file', buffer, {
      filename,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });

const validRows = [
  {
    sku: 'imp-001',
    name: 'ACC Gold PPC Cement',
    category: 'Cement > OPC Cement',
    brand: 'ACC',
    size_variant: '50 kg bag',
    unit: 'bag',
    price: 390.5,
    stock: 100,
    photos: 'https://example.com/acc-1.jpg, https://example.com/acc-2.jpg',
    description: 'Weather resistant PPC',
  },
  {
    sku: 'IMP-002',
    name: 'JSW Neosteel 12 mm',
    category: 'TMT Bars',
    brand: 'JSW',
    unit: 'kg',
    price: 66.75,
    stock: 0,
  },
];

describe('POST /admin/products/import', () => {
  it('imports products from an xlsx sheet', async () => {
    const response = await upload(await buildWorkbook(validRows));

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      totalRows: 2,
      created: 2,
      updated: 0,
      failed: 0,
      errors: [],
    });

    const cement = await prisma.product.findUniqueOrThrow({ where: { sku: 'IMP-001' } });
    expect(cement).toMatchObject({
      name: 'ACC Gold PPC Cement',
      brand: 'ACC',
      unit: 'BAG',
      pricePaise: 39050,
      stockQuantity: 100,
      categoryId: ids.opc.id,
    });
    expect(cement.photos).toHaveLength(2);

    const steel = await prisma.product.findUniqueOrThrow({ where: { sku: 'IMP-002' } });
    expect(steel).toMatchObject({ unit: 'KG', pricePaise: 6675, categoryId: ids.tmt.id });
  });

  it('is safe to re-run: existing SKUs are updated, not duplicated', async () => {
    await upload(await buildWorkbook(validRows));

    const second = await upload(
      await buildWorkbook([{ ...validRows[0], price: 400, brand: 'ACC Cement' }]),
    );

    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ totalRows: 1, created: 0, updated: 1, failed: 0 });

    const products = await prisma.product.findMany({ where: { sku: 'IMP-001' } });
    expect(products).toHaveLength(1);
    expect(products[0]?.pricePaise).toBe(40000);
    expect(products[0]?.brand).toBe('ACC Cement');
  });

  it('reports bad rows individually and still imports the good ones', async () => {
    const buffer = await buildWorkbook([
      { ...validRows[0], sku: 'IMP-OK' },
      { ...validRows[1], sku: 'IMP-BAD-UNIT', unit: 'bottle' },
      { ...validRows[1], sku: 'IMP-BAD-CATEGORY', category: 'Unobtanium' },
      { ...validRows[1], sku: 'IMP-BAD-NAME', name: '' },
      { ...validRows[1], sku: 'IMP-BAD-PRICE', price: 'free' },
    ]);

    const response = await upload(buffer);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ totalRows: 5, created: 1, updated: 0, failed: 4 });

    const errors = response.body.data.errors as { row: number; sku: string; field: string }[];
    expect(errors).toHaveLength(4);
    expect(errors.map((error) => error.row)).toEqual([3, 4, 5, 6]);
    expect(errors.find((error) => error.sku === 'IMP-BAD-UNIT')?.field).toBe('unit');
    expect(errors.find((error) => error.sku === 'IMP-BAD-CATEGORY')?.field).toBe('category');
    expect(errors.find((error) => error.sku === 'IMP-BAD-NAME')?.field).toBe('name');
    expect(errors.find((error) => error.sku === 'IMP-BAD-PRICE')?.field).toBe('price');

    await expect(prisma.product.count()).resolves.toBe(1);
  });

  it('keeps a hidden product hidden when it is re-imported', async () => {
    await prisma.product.create({
      data: productData({ sku: 'IMP-001', categoryId: ids.opc.id, isActive: false }),
    });

    const response = await upload(await buildWorkbook([validRows[0]]));

    expect(response.body.data).toMatchObject({ created: 0, updated: 1 });
    const product = await prisma.product.findUniqueOrThrow({ where: { sku: 'IMP-001' } });
    expect(product.isActive).toBe(false);
    expect(product.pricePaise).toBe(39050);
  });

  it('rejects a sheet without the required columns', async () => {
    const buffer = await buildWorkbook([{ sku: 'IMP-001', name: 'Cement', price: 100 }], [
      'sku',
      'name',
      'price',
    ]);

    const response = await upload(buffer);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_IMPORT_FILE');
    expect(response.body.error.message).toContain('category');
    expect(response.body.error.message).toContain('unit');
  });

  it('rejects a missing file and a non-xlsx file', async () => {
    const missing = await api().post(`${API}/admin/products/import`).set(auth(token));
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('INVALID_IMPORT_FILE');

    const wrongType = await upload(Buffer.from('sku,name\nA,Product'), 'products.csv');
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error.code).toBe('INVALID_IMPORT_FILE');

    const garbage = await upload(Buffer.from('this is not a workbook'), 'products.xlsx');
    expect(garbage.status).toBe(400);
    expect(garbage.body.error.code).toBe('INVALID_IMPORT_FILE');
  });

  it('rejects a non-zip file and a zip with no directory', async () => {
    const plain = await upload(Buffer.from('this is not a workbook'), 'products.xlsx');
    expect(plain.status).toBe(400);
    expect(plain.body.error.code).toBe('INVALID_IMPORT_FILE');
    expect(plain.body.error.message).toContain('zip signature');

    const fakeZip = await upload(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), 'products.xlsx');
    expect(fakeZip.status).toBe(400);
    expect(fakeZip.body.error.code).toBe('INVALID_IMPORT_FILE');
    expect(fakeZip.body.error.message).toContain('zip directory');
  });

  it('rejects a workbook whose unzipped size is over 50 MB', async () => {
    // A valid zip skeleton whose central directory declares one entry that
    // would inflate past the cap. ExcelJS is never called for it.
    const name = Buffer.from('a');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(50 * 1024 * 1024 + 1, 24);
    central.writeUInt16LE(name.length, 28);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(central.length + name.length, 12);
    eocd.writeUInt32LE(local.length + name.length, 16);
    const bomb = Buffer.concat([local, name, central, name, eocd]);

    const response = await upload(bomb);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_IMPORT_FILE');
    expect(response.body.error.message).toContain('too large when unzipped');
  });

  it('rejects a sheet with more than 5000 data rows', async () => {
    const ExcelJS = (await import('exceljs')).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Products');
    sheet.addRow(['sku', 'name', 'category', 'brand', 'unit', 'price']);
    for (let row = 0; row <= 5000; row += 1) {
      sheet.addRow([`IMP-${row}`, 'Cement Bag', 'TMT Bars', 'ACC', 'bag', 100]);
    }
    const buffer = Buffer.from((await workbook.xlsx.writeBuffer()) as ArrayBuffer);

    const response = await upload(buffer);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_IMPORT_FILE');
    expect(response.body.error.message).toContain('at most 5000');
    await expect(prisma.product.count()).resolves.toBe(0);
  }, 30_000);

  it('is admin only', async () => {
    const { token: customerToken } = await signUpOrLogin('9876500060', {
      accountType: AccountType.CUSTOMER,
      name: 'Ramesh Kumar',
    });

    const response = await upload(await buildWorkbook(validRows), 'products.xlsx', customerToken);

    expect(response.status).toBe(403);
  });
});
