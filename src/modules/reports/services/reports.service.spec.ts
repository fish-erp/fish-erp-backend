import ExcelJS from 'exceljs';
import { PassThrough } from 'node:stream';
import { Prisma } from '../../../generated/prisma/client.js';
import type { PrismaService } from '../../../infrastructure/database/prisma/prisma.service.js';
import { ReportsService } from './reports.service.js';

describe('ReportsService', () => {
  const queryRawMock = jest.fn();
  const movementFindManyMock = jest.fn();
  const exportFindManyMock = jest.fn();
  const exportInvoiceFindManyMock = jest.fn();
  const prisma = {
    $queryRaw: queryRawMock,
    inventoryMovement: { findMany: movementFindManyMock },
    exportProduct: { findMany: exportFindManyMock },
    exportInvoice: { findMany: exportInvoiceFindManyMock },
  } as unknown as PrismaService;
  const service = new ReportsService(prisma);

  beforeEach(() => jest.clearAllMocks());

  it('uses inclusive Vietnam calendar dates', () => {
    const range = service.parseRange({ from: '2026-09-01', to: '2026-09-03', includePrice: false });
    expect(range.from.toISOString()).toBe('2026-08-31T17:00:00.000Z');
    expect(range.toExclusive.toISOString()).toBe('2026-09-03T17:00:00.000Z');
  });

  it('omits every price column when includePrice is false and includes totals row', async () => {
    queryRawMock.mockResolvedValue([
      {
        productCode: 'MED-001',
        productName: 'LAVO',
        productUnit: 'chai',
        productType: 'MEDICINE',
        productPrice: new Prisma.Decimal(800000),
        openingQuantity: 2n,
        importedQuantity: 3n,
        cancelledImportQuantity: 0n,
        exportedQuantity: 1n,
        cancelledExportQuantity: 0n,
        closingQuantity: 4n,
      },
    ] as never);
    movementFindManyMock.mockResolvedValue([]);
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    await service.writeInventory(stream, service.parseRange({
      from: '2026-09-01',
      to: '2026-09-03',
      includePrice: false,
    }));

    const workbook = new ExcelJS.Workbook();
    const reader = new PassThrough();
    reader.end(Buffer.concat(chunks));
    await workbook.xlsx.read(reader);
    const summarySheet = workbook.getWorksheet('Nhập xuất tồn')!;
    const detailSheet = workbook.getWorksheet('Chi tiết biến động')!;
    const headers = summarySheet.getRow(4).values;
    expect(headers).toContain('Tên sản phẩm');
    expect(headers).toContain('Tồn cuối kỳ');
    expect(headers).not.toContain('Giá bán hiện tại (đ)');
    expect(headers).not.toContain('Giá trị tồn cuối (đ)');
    expect(detailSheet.getRow(4).values).not.toContain('Đơn giá (đ)');
    expect(summarySheet.getCell('F5').value).toBe(2);
    expect(summarySheet.getCell('K6').value).toBe(4);
  });

  it('exports sales workbook with summary and detail sheets in Vietnam timezone', async () => {
    exportInvoiceFindManyMock.mockResolvedValue([
      {
        id: 'inv-1',
        invoiceCode: 'INV-202609-0001',
        customerId: null,
        exportType: 'DELIVERY',
        customerName: 'Anh Hai',
        customerPhone: '0901234567',
        deliveryAddress: 'Long An',
        exportNote: 'Giao sáng',
        shippingFee: new Prisma.Decimal(20000),
        completedAt: new Date('2026-09-01T01:30:00.000Z'), // 08:30 VN
        exportProducts: [{ exportQuantity: 5, unitPrice: new Prisma.Decimal(100000) }],
        payments: [{ amount: new Prisma.Decimal(200000), reversedAt: null }],
      },
    ]);
    exportFindManyMock.mockResolvedValue([
      {
        id: 'line-1',
        exportQuantity: 5,
        unitPrice: new Prisma.Decimal(100000),
        originalPrice: new Prisma.Decimal(120000),
        lineNote: null,
        productCodeSnapshot: 'SP-01',
        productNameSnapshot: 'Thuốc cá A',
        productUnitSnapshot: 'chai',
        product: { productCode: 'SP-01', productName: 'Thuốc cá A', productUnit: 'chai' },
        exportInvoice: {
          invoiceCode: 'INV-202609-0001',
          exportType: 'DELIVERY',
          customerName: 'Anh Hai',
          customerPhone: '0901234567',
          completedAt: new Date('2026-09-01T01:30:00.000Z'),
        },
      },
    ]);

    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    await service.writeSales(stream, service.parseRange({
      from: '2026-09-01',
      to: '2026-09-03',
      includePrice: true,
    }));

    const workbook = new ExcelJS.Workbook();
    const reader = new PassThrough();
    reader.end(Buffer.concat(chunks));
    await workbook.xlsx.read(reader);
    const invSheet = workbook.getWorksheet('Tổng hợp hóa đơn')!;
    expect(invSheet.getCell('K5').value).toBe(520000);
    expect(invSheet.getCell('M5').value).toBe(320000);
    expect((invSheet.getCell('B5').value as Date).toISOString()).toBe('2026-09-01T08:30:00.000Z');
  });

  it('exports customers debt sheet with totals row', async () => {
    queryRawMock.mockResolvedValue([
      {
        name: 'Anh Ba',
        phoneNumber: '0912345678',
        address: 'Tân Ninh',
        openingDebt: new Prisma.Decimal(1000000),
        openingDebtNote: 'Nợ sổ cũ',
        archived: false,
        totalPurchased: new Prisma.Decimal(500000),
        totalPaid: new Prisma.Decimal(300000),
        outstandingAmount: new Prisma.Decimal(1200000),
        advanceAmount: new Prisma.Decimal(0),
      },
    ] as never);

    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    await service.writeCustomers(stream);

    const workbook = new ExcelJS.Workbook();
    const reader = new PassThrough();
    reader.end(Buffer.concat(chunks));
    await workbook.xlsx.read(reader);
    const sheet = workbook.getWorksheet('Công nợ khách hàng')!;
    expect(sheet.getCell('E5').value).toBe(1000000);
    expect(sheet.getCell('I5').value).toBe(1200000);
    expect(sheet.getCell('I6').value).toBe(1200000);
  });
});
