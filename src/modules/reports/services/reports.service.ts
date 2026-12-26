import { BadRequestException, Injectable } from '@nestjs/common';
import ExcelJS from 'exceljs';
import type { Writable } from 'node:stream';
import { Prisma } from '../../../generated/prisma/client.js';
import { ExportStatus, InventoryMovementType } from '../../../common/domain/enums.js';
import { PrismaService } from '../../../infrastructure/database/prisma/prisma.service.js';
import type { ExportReportQueryDto } from '../dto/export-report-query.dto.js';

export interface ReportRange {
  from: Date;
  toExclusive: Date;
  fromLabel: string;
  toLabel: string;
  includePrice: boolean;
}

interface InventorySummaryRow {
  productCode: string;
  productName: string;
  productUnit: string;
  productType: string;
  productPrice: Prisma.Decimal;
  openingQuantity: bigint;
  importedQuantity: bigint;
  cancelledImportQuantity: bigint;
  exportedQuantity: bigint;
  cancelledExportQuantity: bigint;
  closingQuantity: bigint;
}

interface CustomerDebtRow {
  name: string;
  phoneNumber: string | null;
  address: string | null;
  openingDebt: Prisma.Decimal;
  openingDebtNote: string | null;
  archived: boolean;
  totalPurchased: Prisma.Decimal;
  totalPaid: Prisma.Decimal;
  outstandingAmount: Prisma.Decimal;
  advanceAmount: Prisma.Decimal;
}

const COLORS = {
  primary: 'FF0B63CE',
  primaryDark: 'FF074B9A',
  secondary: 'FFE2EFFF',
  zebra: 'FFF8FAFC',
  border: 'FFCBD5E1',
  text: 'FF0F172A',
  muted: 'FF475569',
  danger: 'FFC23B55',
  success: 'FF16845B',
  white: 'FFFFFFFF',
};

const FONT_NAME = 'Arial';
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  parseRange(query: ExportReportQueryDto): ReportRange {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(query.from) || !datePattern.test(query.to)) {
      throw new BadRequestException('Ngày báo cáo phải có định dạng YYYY-MM-DD');
    }
    const from = new Date(`${query.from}T00:00:00+07:00`);
    const toStart = new Date(`${query.to}T00:00:00+07:00`);
    if (Number.isNaN(from.getTime()) || Number.isNaN(toStart.getTime()) || from > toStart) {
      throw new BadRequestException('Khoảng ngày báo cáo không hợp lệ');
    }
    const toExclusive = new Date(toStart.getTime() + 24 * 60 * 60 * 1000);
    return {
      from,
      toExclusive,
      fromLabel: query.from,
      toLabel: query.to,
      includePrice: query.includePrice,
    };
  }

  async writeInventory(output: Writable, range: ReportRange): Promise<void> {
    const workbook = this.createWorkbook(output);

    // ─── SHEET 1: NHẬP XUẤT TỒN ───────────────────────────────────────────
    const summaryColumns: Partial<ExcelJS.Column>[] = [
      { header: 'STT', key: 'stt', width: 7 },
      { header: 'Mã sản phẩm', key: 'productCode', width: 16 },
      { header: 'Tên sản phẩm', key: 'productName', width: 34 },
      { header: 'Loại', key: 'productType', width: 15 },
      { header: 'ĐVT', key: 'productUnit', width: 11 },
      { header: 'Tồn đầu kỳ', key: 'openingQuantity', width: 15, style: { numFmt: '#,##0' } },
      { header: 'Nhập kho', key: 'importedQuantity', width: 14, style: { numFmt: '#,##0' } },
      { header: 'Hủy nhập', key: 'cancelledImportQuantity', width: 14, style: { numFmt: '#,##0' } },
      { header: 'Xuất kho', key: 'exportedQuantity', width: 14, style: { numFmt: '#,##0' } },
      { header: 'Hủy xuất', key: 'cancelledExportQuantity', width: 14, style: { numFmt: '#,##0' } },
      { header: 'Tồn cuối kỳ', key: 'closingQuantity', width: 15, style: { numFmt: '#,##0' } },
    ];
    if (range.includePrice) {
      summaryColumns.push(
        { header: 'Giá bán hiện tại (đ)', key: 'productPrice', width: 20, style: { numFmt: '#,##0' } },
        { header: 'Giá trị tồn cuối (đ)', key: 'closingValue', width: 22, style: { numFmt: '#,##0' } },
      );
    }

    const summary = workbook.addWorksheet('Nhập xuất tồn', {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: this.defaultPageSetup('4:4'),
    });
    summary.columns = this.stripHeaders(summaryColumns);
    this.writeBanner(
      summary,
      summaryColumns.length,
      'BÁO CÁO NHẬP – XUẤT – TỒN KHO',
      `Từ ngày ${this.formatDateLabel(range.fromLabel)} đến ngày ${this.formatDateLabel(range.toLabel)}`,
    );
    this.styleHeader(summary.getRow(4), summaryColumns);
    summary.autoFilter = { from: 'A4', to: `${this.columnLetter(summaryColumns.length)}4` };

    const rows = await this.inventorySummary(range);
    let totOpening = 0;
    let totImported = 0;
    let totCancelImp = 0;
    let totExported = 0;
    let totCancelExp = 0;
    let totClosing = 0;
    let totValue = 0;

    rows.forEach((row, index) => {
      const opening = Number(row.openingQuantity);
      const imported = Number(row.importedQuantity);
      const cancelledImport = Number(row.cancelledImportQuantity);
      const exported = Number(row.exportedQuantity);
      const cancelledExport = Number(row.cancelledExportQuantity);
      const closing = Number(row.closingQuantity);
      const price = Number(row.productPrice);
      const value = closing * price;

      totOpening += opening;
      totImported += imported;
      totCancelImp += cancelledImport;
      totExported += exported;
      totCancelExp += cancelledExport;
      totClosing += closing;
      totValue += value;

      const excelRow = summary.addRow({
        stt: index + 1,
        productCode: row.productCode,
        productName: row.productName,
        productType: this.productTypeLabel(row.productType),
        productUnit: row.productUnit,
        openingQuantity: opening,
        importedQuantity: imported,
        cancelledImportQuantity: cancelledImport,
        exportedQuantity: exported,
        cancelledExportQuantity: cancelledExport,
        closingQuantity: closing,
        ...(range.includePrice ? { productPrice: price, closingValue: value } : {}),
      });
      this.styleDataRow(
        excelRow,
        summaryColumns.length,
        index,
        [1, 2, 4, 5],
        [6, 7, 8, 9, 10, 11, ...(range.includePrice ? [12, 13] : [])],
      );
      if (closing < 0) {
        excelRow.getCell(11).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.danger } };
      } else {
        excelRow.getCell(11).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.text } };
      }
      excelRow.commit();
    });

    const summaryTotalRow = summary.addRow({
      productName: `TỔNG CỘNG (${rows.length} sản phẩm)`,
      openingQuantity: totOpening,
      importedQuantity: totImported,
      cancelledImportQuantity: totCancelImp,
      exportedQuantity: totExported,
      cancelledExportQuantity: totCancelExp,
      closingQuantity: totClosing,
      ...(range.includePrice ? { closingValue: totValue } : {}),
    });
    this.styleTotalRow(
      summaryTotalRow,
      summaryColumns.length,
      [6, 7, 8, 9, 10, 11, ...(range.includePrice ? [13] : [])],
    );
    summary.commit();

    // ─── SHEET 2: CHI TIẾT BIẾN ĐỘNG ─────────────────────────────────────
    const detailColumns: Partial<ExcelJS.Column>[] = [
      { header: 'STT', key: 'stt', width: 7 },
      { header: 'Thời gian', key: 'occurredAt', width: 20, style: { numFmt: 'dd/mm/yyyy hh:mm' } },
      { header: 'Loại biến động', key: 'movementType', width: 22 },
      { header: 'Mã phiếu', key: 'documentCode', width: 20 },
      { header: 'Mã sản phẩm', key: 'productCode', width: 16 },
      { header: 'Tên sản phẩm', key: 'productName', width: 34 },
      { header: 'ĐVT', key: 'productUnit', width: 11 },
      { header: 'Thay đổi SL', key: 'quantityDelta', width: 15, style: { numFmt: '+#,##0;-#,##0;0' } },
    ];
    if (range.includePrice) {
      detailColumns.push(
        { header: 'Đơn giá (đ)', key: 'unitPrice', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Thành tiền (đ)', key: 'amount', width: 20, style: { numFmt: '#,##0' } },
      );
    }

    const detail = workbook.addWorksheet('Chi tiết biến động', {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: this.defaultPageSetup('4:4'),
    });
    detail.columns = this.stripHeaders(detailColumns);
    this.writeBanner(
      detail,
      detailColumns.length,
      'CHI TIẾT BIẾN ĐỘNG KHO HÀNG',
      `Từ ngày ${this.formatDateLabel(range.fromLabel)} đến ngày ${this.formatDateLabel(range.toLabel)}`,
    );
    this.styleHeader(detail.getRow(4), detailColumns);
    detail.autoFilter = { from: 'A4', to: `${this.columnLetter(detailColumns.length)}4` };

    let cursor: string | undefined;
    let rowIdx = 0;
    let totalDelta = 0;
    let totalAmount = 0;
    do {
      const movements = await this.prisma.inventoryMovement.findMany({
        where: { occurredAt: { gte: range.from, lt: range.toExclusive } },
        take: 1000,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        include: { product: true },
      });
      for (const movement of movements) {
        const unitPrice = movement.unitPrice ? Number(movement.unitPrice) : null;
        const amount = unitPrice === null ? null : Math.abs(movement.quantityDelta) * unitPrice;
        totalDelta += movement.quantityDelta;
        if (amount !== null) totalAmount += amount;

        const excelRow = detail.addRow({
          stt: rowIdx + 1,
          occurredAt: this.toVietnamExcelDate(movement.occurredAt),
          movementType: this.movementLabel(movement.movementType),
          documentCode: movement.documentCode,
          productCode: movement.product.productCode,
          productName: movement.product.productName,
          productUnit: movement.product.productUnit,
          quantityDelta: movement.quantityDelta,
          ...(range.includePrice ? { unitPrice, amount } : {}),
        });
        this.styleDataRow(
          excelRow,
          detailColumns.length,
          rowIdx,
          [1, 2, 3, 4, 5, 7],
          [8, ...(range.includePrice ? [9, 10] : [])],
        );
        excelRow.getCell(8).font = {
          name: FONT_NAME,
          size: 11,
          bold: true,
          color: { argb: movement.quantityDelta < 0 ? COLORS.danger : COLORS.success },
        };
        excelRow.commit();
        rowIdx += 1;
      }
      cursor = movements.length === 1000 ? movements.at(-1)?.id : undefined;
    } while (cursor);

    const detailTotalRow = detail.addRow({
      productName: `TỔNG CỘNG (${rowIdx} lượt biến động)`,
      quantityDelta: totalDelta,
      ...(range.includePrice ? { amount: totalAmount } : {}),
    });
    this.styleTotalRow(
      detailTotalRow,
      detailColumns.length,
      [8, ...(range.includePrice ? [10] : [])],
    );
    detail.commit();
    await workbook.commit();
  }

  async writeSales(output: Writable, range: ReportRange): Promise<void> {
    const workbook = this.createWorkbook(output);

    // ─── SHEET 1: TỔNG HỢP HÓA ĐƠN / PHIẾU GIAO HÀNG ─────────────────────
    const invoiceColumns: Partial<ExcelJS.Column>[] = [
      { header: 'STT', key: 'stt', width: 7 },
      { header: 'Ngày bán', key: 'completedAt', width: 20, style: { numFmt: 'dd/mm/yyyy hh:mm' } },
      { header: 'Mã phiếu', key: 'invoiceCode', width: 19 },
      { header: 'Hình thức', key: 'exportType', width: 14 },
      { header: 'Khách hàng', key: 'customerName', width: 24 },
      { header: 'Số điện thoại', key: 'customerPhone', width: 16 },
      { header: 'Địa chỉ', key: 'deliveryAddress', width: 28 },
      { header: 'Tổng SL', key: 'totalQuantity', width: 12, style: { numFmt: '#,##0' } },
    ];
    if (range.includePrice) {
      invoiceColumns.push(
        { header: 'Tiền hàng (đ)', key: 'goodsAmount', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Phí ship (đ)', key: 'shippingFee', width: 15, style: { numFmt: '#,##0' } },
        { header: 'Thành tiền (đ)', key: 'totalAmount', width: 19, style: { numFmt: '#,##0' } },
        { header: 'Khách thanh toán (đ)', key: 'paidAmount', width: 20, style: { numFmt: '#,##0' } },
        { header: 'Nợ mới (đ)', key: 'outstandingAmount', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Trạng thái TT', key: 'paymentStatus', width: 16 },
      );
    }
    invoiceColumns.push({ header: 'Ghi chú', key: 'exportNote', width: 26 });

    const invoiceSheet = workbook.addWorksheet('Tổng hợp hóa đơn', {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: this.defaultPageSetup('4:4'),
    });
    invoiceSheet.columns = this.stripHeaders(invoiceColumns);
    this.writeBanner(
      invoiceSheet,
      invoiceColumns.length,
      'BÁO CÁO BÁN HÀNG – TỔNG HỢP PHIẾU GIAO HÀNG',
      `Từ ngày ${this.formatDateLabel(range.fromLabel)} đến ngày ${this.formatDateLabel(range.toLabel)}`,
    );
    this.styleHeader(invoiceSheet.getRow(4), invoiceColumns);
    invoiceSheet.autoFilter = { from: 'A4', to: `${this.columnLetter(invoiceColumns.length)}4` };

    const invoices = await this.prisma.exportInvoice.findMany({
      where: {
        exportStatus: ExportStatus.COMPLETED,
        deleteAt: null,
        completedAt: { gte: range.from, lt: range.toExclusive },
      },
      orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
      include: { exportProducts: true, payments: true },
    });

    const fifoMap = await this.getFifoMap(invoices.map((i) => i.customerId));

    let invQtySum = 0;
    let invGoodsSum = 0;
    let invShipSum = 0;
    let invTotalSum = 0;
    let invPaidSum = 0;
    let invDebtSum = 0;

    invoices.forEach((inv, index) => {
      const totalQty = inv.exportProducts.reduce((s, p) => s + p.exportQuantity, 0);
      const goodsAmount = inv.exportProducts.reduce(
        (s, p) => s + Number(p.unitPrice ?? 0) * p.exportQuantity,
        0,
      );
      const shippingFee = Number(inv.shippingFee ?? 0);
      const totalAmount = goodsAmount + shippingFee;
      const fifo = fifoMap.get(inv.id);
      const paidAmount = fifo
        ? fifo.allocatedPaid
        : inv.payments.filter((p) => !p.reversedAt).reduce((s, p) => s + Number(p.amount), 0);
      const outstandingAmount = fifo ? fifo.outstanding : Math.max(0, totalAmount - paidAmount);
      const paymentStatus = outstandingAmount <= 0 ? 'Đã trả đủ' : paidAmount > 0 ? 'Trả một phần' : 'Chưa trả';

      invQtySum += totalQty;
      invGoodsSum += goodsAmount;
      invShipSum += shippingFee;
      invTotalSum += totalAmount;
      invPaidSum += paidAmount;
      invDebtSum += outstandingAmount;

      const excelRow = invoiceSheet.addRow({
        stt: index + 1,
        completedAt: inv.completedAt ? this.toVietnamExcelDate(inv.completedAt) : null,
        invoiceCode: inv.invoiceCode,
        exportType: inv.exportType === 'DELIVERY' ? 'Giao hàng' : 'Tại nhà',
        customerName: inv.customerName ?? 'Khách lẻ',
        customerPhone: inv.customerPhone ?? '',
        deliveryAddress: inv.deliveryAddress ?? '',
        totalQuantity: totalQty,
        ...(range.includePrice
          ? {
              goodsAmount,
              shippingFee,
              totalAmount,
              paidAmount,
              outstandingAmount,
              paymentStatus,
            }
          : {}),
        exportNote: inv.exportNote ?? '',
      });

      this.styleDataRow(
        excelRow,
        invoiceColumns.length,
        index,
        [1, 2, 3, 4, 6, ...(range.includePrice ? [14] : [])],
        [8, ...(range.includePrice ? [9, 10, 11, 12, 13] : [])],
      );
      if (range.includePrice) {
        excelRow.getCell(11).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.text } };
        excelRow.getCell(12).font = { name: FONT_NAME, size: 11, color: { argb: COLORS.primary } };
        if (outstandingAmount > 0) {
          excelRow.getCell(13).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.danger } };
          excelRow.getCell(14).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.danger } };
        } else {
          excelRow.getCell(14).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.success } };
        }
      }
      excelRow.commit();
    });

    const invTotalRow = invoiceSheet.addRow({
      customerName: `TỔNG CỘNG (${invoices.length} phiếu)`,
      totalQuantity: invQtySum,
      ...(range.includePrice
        ? {
            goodsAmount: invGoodsSum,
            shippingFee: invShipSum,
            totalAmount: invTotalSum,
            paidAmount: invPaidSum,
            outstandingAmount: invDebtSum,
          }
        : {}),
    });
    this.styleTotalRow(
      invTotalRow,
      invoiceColumns.length,
      [8, ...(range.includePrice ? [9, 10, 11, 12, 13] : [])],
    );
    invoiceSheet.commit();

    // ─── SHEET 2: CHI TIẾT BÁN HÀNG ───────────────────────────────────────
    const columns: Partial<ExcelJS.Column>[] = [
      { header: 'STT', key: 'stt', width: 7 },
      { header: 'Ngày bán', key: 'completedAt', width: 20, style: { numFmt: 'dd/mm/yyyy hh:mm' } },
      { header: 'Mã phiếu', key: 'invoiceCode', width: 19 },
      { header: 'Hình thức', key: 'exportType', width: 14 },
      { header: 'Khách hàng', key: 'customerName', width: 24 },
      { header: 'Số điện thoại', key: 'customerPhone', width: 16 },
      { header: 'Mã sản phẩm', key: 'productCode', width: 16 },
      { header: 'Tên sản phẩm', key: 'productName', width: 32 },
      { header: 'ĐVT', key: 'productUnit', width: 11 },
      { header: 'Số lượng', key: 'quantity', width: 12, style: { numFmt: '#,##0' } },
    ];
    if (range.includePrice) {
      columns.push(
        { header: 'Giá gốc (đ)', key: 'originalPrice', width: 16, style: { numFmt: '#,##0' } },
        { header: 'Giảm giá (đ)', key: 'discount', width: 16, style: { numFmt: '#,##0' } },
        { header: 'Đơn giá bán (đ)', key: 'unitPrice', width: 18, style: { numFmt: '#,##0' } },
        { header: 'Thành tiền (đ)', key: 'amount', width: 20, style: { numFmt: '#,##0' } },
      );
    }
    columns.push({ header: 'Ghi chú dòng', key: 'lineNote', width: 24 });

    const sheet = workbook.addWorksheet('Chi tiết bán hàng', {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: this.defaultPageSetup('4:4'),
    });
    sheet.columns = this.stripHeaders(columns);
    this.writeBanner(
      sheet,
      columns.length,
      'CHI TIẾT MẶT HÀNG ĐÃ BÁN',
      `Từ ngày ${this.formatDateLabel(range.fromLabel)} đến ngày ${this.formatDateLabel(range.toLabel)}`,
    );
    this.styleHeader(sheet.getRow(4), columns);
    sheet.autoFilter = { from: 'A4', to: `${this.columnLetter(columns.length)}4` };

    let cursor: string | undefined;
    let lineIdx = 0;
    let lineQtySum = 0;
    let lineAmtSum = 0;
    do {
      const lines = await this.prisma.exportProduct.findMany({
        where: {
          exportInvoice: {
            exportStatus: ExportStatus.COMPLETED,
            deleteAt: null,
            completedAt: { gte: range.from, lt: range.toExclusive },
          },
        },
        take: 1000,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        orderBy: [{ exportInvoice: { completedAt: 'asc' } }, { id: 'asc' }],
        include: { product: true, exportInvoice: true },
      });
      for (const line of lines) {
        const unitPrice = line.unitPrice ? Number(line.unitPrice) : 0;
        const origPrice = line.originalPrice ? Number(line.originalPrice) : unitPrice;
        const discount = Math.max(0, origPrice - unitPrice);
        const amount = unitPrice * line.exportQuantity;
        lineQtySum += line.exportQuantity;
        lineAmtSum += amount;

        const excelRow = sheet.addRow({
          stt: lineIdx + 1,
          completedAt: line.exportInvoice.completedAt
            ? this.toVietnamExcelDate(line.exportInvoice.completedAt)
            : null,
          invoiceCode: line.exportInvoice.invoiceCode,
          exportType: line.exportInvoice.exportType === 'DELIVERY' ? 'Giao hàng' : 'Tại nhà',
          customerName: line.exportInvoice.customerName ?? 'Khách lẻ',
          customerPhone: line.exportInvoice.customerPhone ?? '',
          productCode: line.productCodeSnapshot ?? line.product.productCode,
          productName: line.productNameSnapshot ?? line.product.productName,
          productUnit: line.productUnitSnapshot ?? line.product.productUnit,
          quantity: line.exportQuantity,
          ...(range.includePrice ? { originalPrice: origPrice, discount, unitPrice, amount } : {}),
          lineNote: line.lineNote ?? '',
        });
        this.styleDataRow(
          excelRow,
          columns.length,
          lineIdx,
          [1, 2, 3, 4, 6, 7, 9],
          [10, ...(range.includePrice ? [11, 12, 13, 14] : [])],
        );
        excelRow.commit();
        lineIdx += 1;
      }
      cursor = lines.length === 1000 ? lines.at(-1)?.id : undefined;
    } while (cursor);

    const lineTotalRow = sheet.addRow({
      productName: `TỔNG CỘNG (${lineIdx} dòng hàng)`,
      quantity: lineQtySum,
      ...(range.includePrice ? { amount: lineAmtSum } : {}),
    });
    this.styleTotalRow(
      lineTotalRow,
      columns.length,
      [10, ...(range.includePrice ? [14] : [])],
    );
    sheet.commit();
    await workbook.commit();
  }

  async writeCustomers(output: Writable): Promise<void> {
    const workbook = this.createWorkbook(output);
    const columns: Partial<ExcelJS.Column>[] = [
      { header: 'STT', key: 'stt', width: 7 },
      { header: 'Tên khách hàng', key: 'name', width: 28 },
      { header: 'Số điện thoại', key: 'phoneNumber', width: 17 },
      { header: 'Địa chỉ', key: 'address', width: 32 },
      { header: 'Nợ đầu kỳ (đ)', key: 'openingDebt', width: 18, style: { numFmt: '#,##0' } },
      { header: 'Tổng tiền mua (đ)', key: 'totalPurchased', width: 20, style: { numFmt: '#,##0' } },
      { header: 'Tổng phải trả (đ)', key: 'totalReceivable', width: 20, style: { numFmt: '#,##0' } },
      { header: 'Đã thanh toán (đ)', key: 'totalPaid', width: 20, style: { numFmt: '#,##0' } },
      { header: 'Tiền nợ hiện tại (đ)', key: 'outstandingAmount', width: 20, style: { numFmt: '#,##0' } },
      { header: 'Tiền trả trước (đ)', key: 'advanceAmount', width: 19, style: { numFmt: '#,##0' } },
      { header: 'Trạng thái', key: 'status', width: 16 },
      { header: 'Ghi chú nợ đầu kỳ', key: 'openingDebtNote', width: 28 },
    ];

    const sheet = workbook.addWorksheet('Công nợ khách hàng', {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: this.defaultPageSetup('4:4'),
    });
    sheet.columns = this.stripHeaders(columns);
    this.writeBanner(
      sheet,
      columns.length,
      'BÁO CÁO KHÁCH HÀNG & CÔNG NỢ',
      'Tổng hợp toàn bộ khách hàng đang hoạt động và ngừng sử dụng',
    );
    this.styleHeader(sheet.getRow(4), columns);
    sheet.autoFilter = { from: 'A4', to: `${this.columnLetter(columns.length)}4` };

    const rows = await this.prisma.$queryRaw<CustomerDebtRow[]>(Prisma.sql`
      SELECT c.name, c.phone_number AS "phoneNumber", c.address,
        COALESCE(c.opening_debt, 0) AS "openingDebt",
        c.opening_debt_note AS "openingDebtNote",
        c.archived,
        COALESCE(purchases.amount, 0) AS "totalPurchased",
        COALESCE(payments.amount, 0) AS "totalPaid",
        GREATEST(0, COALESCE(c.opening_debt, 0) + COALESCE(purchases.amount, 0) - COALESCE(payments.amount, 0)) AS "outstandingAmount",
        GREATEST(0, COALESCE(payments.amount, 0) - (COALESCE(c.opening_debt, 0) + COALESCE(purchases.amount, 0))) AS "advanceAmount"
      FROM fish_erp.customer c
      LEFT JOIN LATERAL (
        SELECT SUM(inv.total) AS amount
        FROM (
          SELECT COALESCE(SUM(ep.unit_price * ep.export_quantity), 0) + COALESCE(ei.shipping_fee, 0) AS total
          FROM fish_erp.export_invoice ei
          JOIN fish_erp.export_product ep ON ep.export_invoice_id = ei.id
          WHERE ei.customer_id = c.id AND ei."exportStatus" = 'COMPLETED' AND ei.delete_at IS NULL
          GROUP BY ei.id, ei.shipping_fee
        ) inv
      ) purchases ON true
      LEFT JOIN LATERAL (
        SELECT SUM(cp.amount) AS amount
        FROM fish_erp.customer_payment cp
        WHERE cp.customer_id = c.id AND cp.reversed_at IS NULL
      ) payments ON true
      ORDER BY "outstandingAmount" DESC, c.name ASC
    `);

    let sumOpening = 0;
    let sumPurchased = 0;
    let sumReceivable = 0;
    let sumPaid = 0;
    let sumDebt = 0;
    let sumAdvance = 0;

    rows.forEach((r, index) => {
      const openingDebt = Number(r.openingDebt);
      const totalPurchased = Number(r.totalPurchased);
      const totalReceivable = openingDebt + totalPurchased;
      const totalPaid = Number(r.totalPaid);
      const outstandingAmount = Number(r.outstandingAmount);
      const advanceAmount = Number(r.advanceAmount);

      sumOpening += openingDebt;
      sumPurchased += totalPurchased;
      sumReceivable += totalReceivable;
      sumPaid += totalPaid;
      sumDebt += outstandingAmount;
      sumAdvance += advanceAmount;

      const excelRow = sheet.addRow({
        stt: index + 1,
        name: r.name,
        phoneNumber: r.phoneNumber ?? '',
        address: r.address ?? '',
        openingDebt,
        totalPurchased,
        totalReceivable,
        totalPaid,
        outstandingAmount,
        advanceAmount,
        status: r.archived ? 'Ngừng dùng' : 'Đang dùng',
        openingDebtNote: r.openingDebtNote ?? '',
      });
      this.styleDataRow(excelRow, columns.length, index, [1, 3, 11], [5, 6, 7, 8, 9, 10]);
      excelRow.getCell(8).font = { name: FONT_NAME, size: 11, color: { argb: COLORS.primary } };
      if (outstandingAmount > 0) {
        excelRow.getCell(9).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.danger } };
      }
      if (advanceAmount > 0) {
        excelRow.getCell(10).font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.success } };
      }
      excelRow.commit();
    });

    const totalRow = sheet.addRow({
      name: `TỔNG CỘNG (${rows.length} khách hàng)`,
      openingDebt: sumOpening,
      totalPurchased: sumPurchased,
      totalReceivable: sumReceivable,
      totalPaid: sumPaid,
      outstandingAmount: sumDebt,
      advanceAmount: sumAdvance,
    });
    this.styleTotalRow(totalRow, columns.length, [5, 6, 7, 8, 9, 10]);
    if (sumDebt > 0) {
      totalRow.getCell(9).font = { name: FONT_NAME, size: 12, bold: true, color: { argb: COLORS.danger } };
    }
    sheet.commit();
    await workbook.commit();
  }

  private createWorkbook(output: Writable): ExcelJS.stream.xlsx.WorkbookWriter {
    return new ExcelJS.stream.xlsx.WorkbookWriter({
      stream: output,
      useStyles: true,
      useSharedStrings: false,
    });
  }

  private async getFifoMap(customerIds: Array<string | null>) {
    const validIds = Array.from(new Set(customerIds.filter((id): id is string => Boolean(id))));
    const map = new Map<string, { allocatedPaid: number; outstanding: number }>();
    if (!validIds.length) return map;

    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; allocated_paid: Prisma.Decimal; outstanding: Prisma.Decimal }>
    >(Prisma.sql`
      WITH customer_payments AS (
        SELECT customer_id, COALESCE(SUM(amount), 0) AS total_paid
        FROM fish_erp.customer_payment
        WHERE customer_id IN (${Prisma.join(validIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND reversed_at IS NULL
        GROUP BY customer_id
      ),
      invoice_totals AS (
        SELECT ei.id, ei.customer_id, ei.created_at,
          COALESCE(SUM(ep.unit_price * ep.export_quantity), 0) + COALESCE(ei.shipping_fee, 0) AS invoice_total
        FROM fish_erp.export_invoice ei
        JOIN fish_erp.export_product ep ON ep.export_invoice_id = ei.id
        WHERE ei.customer_id IN (${Prisma.join(validIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND ei."exportStatus" = 'COMPLETED'
          AND ei.delete_at IS NULL
        GROUP BY ei.id, ei.customer_id, ei.created_at, ei.shipping_fee
      ),
      invoice_fifo AS (
        SELECT it.id, it.customer_id, it.invoice_total,
          COALESCE(c.opening_debt, 0) + COALESCE(SUM(it.invoice_total) OVER (
            PARTITION BY it.customer_id
            ORDER BY it.created_at ASC, it.id ASC
            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
          ), 0) AS prev_cum
        FROM invoice_totals it
        JOIN fish_erp.customer c ON c.id = it.customer_id
      )
      SELECT f.id,
        GREATEST(0, LEAST(f.invoice_total, COALESCE(cp.total_paid, 0) - f.prev_cum)) AS allocated_paid,
        GREATEST(0, f.invoice_total - GREATEST(0, LEAST(f.invoice_total, COALESCE(cp.total_paid, 0) - f.prev_cum))) AS outstanding
      FROM invoice_fifo f
      LEFT JOIN customer_payments cp ON cp.customer_id = f.customer_id
    `);

    for (const r of rows) {
      map.set(r.id, { allocatedPaid: Number(r.allocated_paid), outstanding: Number(r.outstanding) });
    }
    return map;
  }

  private async inventorySummary(range: ReportRange): Promise<InventorySummaryRow[]> {
    return this.prisma.$queryRaw<InventorySummaryRow[]>(Prisma.sql`
      SELECT
        product.product_code AS "productCode",
        product.product_name AS "productName",
        product.product_unit AS "productUnit",
        product.type::text AS "productType",
        product.product_price AS "productPrice",
        COALESCE(SUM(movement.quantity_delta) FILTER (WHERE movement.occurred_at < ${range.from}), 0)::bigint AS "openingQuantity",
        COALESCE(SUM(movement.quantity_delta) FILTER (WHERE movement.movement_type = 'IMPORT_COMPLETED' AND movement.occurred_at >= ${range.from} AND movement.occurred_at < ${range.toExclusive}), 0)::bigint AS "importedQuantity",
        COALESCE(-SUM(movement.quantity_delta) FILTER (WHERE movement.movement_type = 'IMPORT_CANCELLED' AND movement.occurred_at >= ${range.from} AND movement.occurred_at < ${range.toExclusive}), 0)::bigint AS "cancelledImportQuantity",
        COALESCE(-SUM(movement.quantity_delta) FILTER (WHERE movement.movement_type = 'EXPORT_COMPLETED' AND movement.occurred_at >= ${range.from} AND movement.occurred_at < ${range.toExclusive}), 0)::bigint AS "exportedQuantity",
        COALESCE(SUM(movement.quantity_delta) FILTER (WHERE movement.movement_type = 'EXPORT_CANCELLED' AND movement.occurred_at >= ${range.from} AND movement.occurred_at < ${range.toExclusive}), 0)::bigint AS "cancelledExportQuantity",
        COALESCE(SUM(movement.quantity_delta) FILTER (WHERE movement.occurred_at < ${range.toExclusive}), 0)::bigint AS "closingQuantity"
      FROM fish_erp.product AS product
      LEFT JOIN fish_erp.inventory_movement AS movement ON movement.product_id = product.id
      WHERE product.delete_at IS NULL
      GROUP BY product.id
      ORDER BY product.product_name ASC
    `);
  }

  private writeBanner(sheet: ExcelJS.Worksheet, colCount: number, title: string, subtitle: string): void {
    const endCol = this.columnLetter(colCount);

    sheet.mergeCells(`A1:${endCol}1`);
    const row1 = sheet.getRow(1);
    row1.height = 30;
    const titleCell = row1.getCell(1);
    titleCell.value = `HVG — ${title}`;
    titleCell.font = { name: FONT_NAME, size: 15, bold: true, color: { argb: COLORS.primaryDark } };
    titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
    row1.commit();

    sheet.mergeCells(`A2:${endCol}2`);
    const row2 = sheet.getRow(2);
    row2.height = 20;
    const subCell = row2.getCell(1);
    const nowLabel = new Intl.DateTimeFormat('vi-VN', {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: 'Asia/Ho_Chi_Minh',
    }).format(new Date());
    subCell.value = `${subtitle}   |   Xuất file lúc: ${nowLabel}`;
    subCell.font = { name: FONT_NAME, size: 10.5, italic: true, color: { argb: COLORS.muted } };
    subCell.alignment = { vertical: 'middle', horizontal: 'left' };
    row2.commit();

    const spacer = sheet.getRow(3);
    spacer.height = 8;
    spacer.commit();
  }

  private stripHeaders(columns: Partial<ExcelJS.Column>[]): Partial<ExcelJS.Column>[] {
    return columns.map(({ header: _header, ...rest }) => rest);
  }

  private styleHeader(row: ExcelJS.Row, columns: Partial<ExcelJS.Column>[]): void {
    row.height = 32;
    for (let c = 1; c <= columns.length; c += 1) {
      const cell = row.getCell(c);
      const rawHeader = columns[c - 1]?.header;
      cell.value = Array.isArray(rawHeader) ? rawHeader.join(' ') : (rawHeader ?? '');
      cell.font = { name: FONT_NAME, size: 11, bold: true, color: { argb: COLORS.white } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.primary } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = {
        top: { style: 'medium', color: { argb: COLORS.primaryDark } },
        bottom: { style: 'medium', color: { argb: COLORS.primaryDark } },
        left: { style: 'thin', color: { argb: COLORS.white } },
        right: { style: 'thin', color: { argb: COLORS.white } },
      };
    }
    row.commit();
  }

  private styleDataRow(
    row: ExcelJS.Row,
    colCount: number,
    index: number,
    centerCols: number[],
    rightCols: number[],
  ): void {
    row.height = 24;
    const bgColor = index % 2 === 1 ? COLORS.zebra : COLORS.white;
    for (let c = 1; c <= colCount; c += 1) {
      const cell = row.getCell(c);
      const horizontal = centerCols.includes(c)
        ? 'center'
        : rightCols.includes(c)
        ? 'right'
        : 'left';
      cell.font = { name: FONT_NAME, size: 11, color: { argb: COLORS.text } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } };
      cell.alignment = { vertical: 'middle', horizontal, wrapText: horizontal === 'left' };
      cell.border = {
        top: { style: 'thin', color: { argb: COLORS.border } },
        bottom: { style: 'thin', color: { argb: COLORS.border } },
        left: { style: 'thin', color: { argb: COLORS.border } },
        right: { style: 'thin', color: { argb: COLORS.border } },
      };
    }
  }

  private styleTotalRow(row: ExcelJS.Row, colCount: number, rightCols: number[]): void {
    row.height = 28;
    for (let c = 1; c <= colCount; c += 1) {
      const cell = row.getCell(c);
      cell.font = { name: FONT_NAME, size: 11.5, bold: true, color: { argb: COLORS.primaryDark } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.secondary } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: rightCols.includes(c) ? 'right' : 'left',
      };
      cell.border = {
        top: { style: 'medium', color: { argb: COLORS.primary } },
        bottom: { style: 'medium', color: { argb: COLORS.primary } },
        left: { style: 'thin', color: { argb: COLORS.border } },
        right: { style: 'thin', color: { argb: COLORS.border } },
      };
    }
    row.commit();
  }

  private defaultPageSetup(printTitlesRow: string): Partial<ExcelJS.PageSetup> {
    return {
      paperSize: 9, // A4
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow,
      margins: {
        left: 0.3,
        right: 0.3,
        top: 0.4,
        bottom: 0.4,
        header: 0.2,
        footer: 0.2,
      },
    };
  }

  private toVietnamExcelDate(date: Date): Date {
    return new Date(date.getTime() + VN_OFFSET_MS);
  }

  private formatDateLabel(ymd: string): string {
    const [y, m, d] = ymd.split('-');
    return `${d}/${m}/${y}`;
  }

  private columnLetter(count: number): string {
    let value = count;
    let result = '';
    while (value > 0) {
      value -= 1;
      result = String.fromCharCode(65 + (value % 26)) + result;
      value = Math.floor(value / 26);
    }
    return result;
  }

  private productTypeLabel(type: string): string {
    return { MEDICINE: 'Thuốc', FEED: 'Thức ăn', OTHER: 'Khác', UNKNOWN: 'Chưa xác định' }[type] ?? type;
  }

  private movementLabel(type: string): string {
    return {
      [InventoryMovementType.OPENING_BALANCE]: 'Tồn đầu kỳ',
      [InventoryMovementType.IMPORT_COMPLETED]: 'Hoàn thành nhập',
      [InventoryMovementType.IMPORT_CANCELLED]: 'Hủy nhập',
      [InventoryMovementType.EXPORT_COMPLETED]: 'Hoàn thành xuất',
      [InventoryMovementType.EXPORT_CANCELLED]: 'Hủy xuất',
    }[type] ?? type;
  }
}
