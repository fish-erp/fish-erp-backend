import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infrastructure/database/prisma/prisma.service.js';
import { normalizeVietnamPhoneNumber } from '../../common/utils/phone-number.js';
import { ExportsService } from '../exports/services/exports.service.js';
import type { AdjustOpeningDebtInput, CustomerInput, CustomerPaymentInput, CustomerQuery, CustomerReversalInput, CustomerUpdate } from './customers.dto.js';

@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService, private readonly exports: ExportsService) {}

  private fields(input: CustomerInput) {
    let phoneNumber: string | null = null;
    if (input.phoneNumber && input.phoneNumber.trim()) {
      phoneNumber = normalizeVietnamPhoneNumber(input.phoneNumber);
      if (!phoneNumber) throw new BadRequestException('Số điện thoại Việt Nam không hợp lệ');
    }
    if (!input.name.trim()) throw new BadRequestException('Vui lòng nhập tên khách hàng');
    const openingDebt = input.openingDebt !== undefined ? new Prisma.Decimal(input.openingDebt) : undefined;
    if (openingDebt !== undefined && openingDebt.lt(0)) {
      throw new BadRequestException('Nợ đầu kỳ không được âm');
    }
    return {
      name: input.name.trim(),
      phoneNumber,
      address: input.address?.trim() || null,
      ...(openingDebt !== undefined ? { openingDebt } : {}),
      ...(input.openingDebtNote !== undefined ? { openingDebtNote: input.openingDebtNote.trim() || null } : {}),
    };
  }

  async create(input: CustomerInput, actor: string) {
    try {
      const data = await this.prisma.customer.create({
        data: { ...this.fields(input), createdBy: actor, updatedBy: actor },
      });
      return {
        ...data,
        openingDebt: Number(data.openingDebt),
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('SĐT đã có khách hàng. Hãy chọn hồ sơ có sẵn (kể cả đã ngừng sử dụng).');
      }
      throw error;
    }
  }

  async update(id: string, input: CustomerUpdate, actor: string) {
    const current = await this.prisma.customer.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Khách hàng không tồn tại');
    const fields = this.fields({
      name: input.name ?? current.name,
      phoneNumber: input.phoneNumber !== undefined ? (input.phoneNumber || undefined) : (current.phoneNumber ?? undefined),
      address: input.address !== undefined ? (input.address ?? undefined) : (current.address ?? undefined),
      openingDebt: input.openingDebt !== undefined ? input.openingDebt : undefined,
      openingDebtNote: input.openingDebtNote !== undefined ? input.openingDebtNote : undefined,
    });
    try {
      const data = await this.prisma.customer.update({
        where: { id },
        data: { ...fields, ...(input.archived !== undefined ? { archived: input.archived } : {}), updatedBy: actor },
      });
      return {
        ...data,
        openingDebt: Number(data.openingDebt),
      };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('SĐT đã được sử dụng');
      }
      throw error;
    }
  }

  async adjustOpeningDebt(id: string, input: AdjustOpeningDebtInput, actor: string) {
    const amount = new Prisma.Decimal(input.amount);
    if (amount.lt(0)) throw new BadRequestException('Số tiền nợ không được âm');
    if (input.mode === 'ADD' && amount.lte(0)) {
      throw new BadRequestException('Số tiền nợ cộng thêm phải lớn hơn 0');
    }

    await this.prisma.$transaction(async tx => {
      const rows = await tx.$queryRaw<Array<{ id: string; opening_debt: Prisma.Decimal; opening_debt_note: string | null }>>(
        Prisma.sql`SELECT id, opening_debt, opening_debt_note FROM fish_erp.customer WHERE id = ${id}::uuid FOR UPDATE`,
      );
      const current = rows[0];
      if (!current) throw new NotFoundException('Khách hàng không tồn tại');

      const nextDebt = input.mode === 'ADD'
        ? new Prisma.Decimal(current.opening_debt).plus(amount)
        : amount;
      const incomingNote = input.note?.trim();
      let nextNote = current.opening_debt_note;
      if (incomingNote) {
        if (input.mode === 'ADD' && current.opening_debt_note) {
          nextNote = `${current.opening_debt_note} | ${incomingNote}`.slice(0, 500);
        } else {
          nextNote = incomingNote.slice(0, 500);
        }
      }

      await tx.customer.update({
        where: { id },
        data: {
          openingDebt: nextDebt,
          openingDebtNote: nextNote,
          updatedBy: actor,
        },
      });
    });

    return this.detail(id, { page: 1, limit: 10 });
  }

  async list(query: CustomerQuery) {
    const search = query.search?.trim();
    const rows = await this.prisma.$queryRaw<Array<{
      id: string;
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
      total: bigint;
    }>>(Prisma.sql`
      WITH summary AS (
        SELECT c.id, c.name, c.phone_number AS "phoneNumber", c.address,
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
        WHERE (${query.archived === 'all'} OR c.archived = ${query.archived === 'true'})
          AND (${!search} OR c.name ILIKE ${'%' + (search ?? '') + '%'} OR (c.phone_number IS NOT NULL AND c.phone_number ILIKE ${'%' + (search ?? '') + '%'}))
        GROUP BY c.id, purchases.amount, payments.amount
      )
      SELECT *, COUNT(*) OVER() AS total FROM summary
      WHERE (${query.debtOnly !== 'true'} OR "outstandingAmount" > 0)
      ORDER BY name, id LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}
    `);
    const total = Number(rows[0]?.total ?? 0);
    return {
      data: rows.map(r => ({
        id: r.id,
        name: r.name,
        phoneNumber: r.phoneNumber,
        address: r.address,
        openingDebt: Number(r.openingDebt),
        openingDebtNote: r.openingDebtNote,
        archived: r.archived,
        totalPurchased: Number(r.totalPurchased),
        totalPaid: Number(r.totalPaid),
        outstandingAmount: Number(r.outstandingAmount),
        advanceAmount: Number(r.advanceAmount),
      })),
      meta: { page: query.page, limit: query.limit, total, totalPages: Math.max(1, Math.ceil(total / query.limit)) },
    };
  }

  async detail(id: string, query: CustomerQuery) {
    const customer = await this.prisma.customer.findUnique({ where: { id } });
    if (!customer) throw new NotFoundException('Khách hàng không tồn tại');

    const [purchasesAgg, paymentsAgg] = await Promise.all([
      this.prisma.$queryRaw<Array<{ total: Prisma.Decimal }>>(Prisma.sql`
        SELECT COALESCE(SUM(inv.total), 0) AS total
        FROM (
          SELECT COALESCE(SUM(ep.unit_price * ep.export_quantity), 0) + COALESCE(ei.shipping_fee, 0) AS total
          FROM fish_erp.export_invoice ei
          JOIN fish_erp.export_product ep ON ep.export_invoice_id = ei.id
          WHERE ei.customer_id = ${id}::uuid AND ei."exportStatus" = 'COMPLETED' AND ei.delete_at IS NULL
          GROUP BY ei.id, ei.shipping_fee
        ) inv
      `),
      this.prisma.customerPayment.aggregate({
        where: { customerId: id, reversedAt: null },
        _sum: { amount: true },
      }),
    ]);

    const openingDebt = Number(customer.openingDebt ?? 0);
    const totalPurchased = Number(purchasesAgg[0]?.total ?? 0);
    const totalReceivable = openingDebt + totalPurchased;
    const totalPaid = Number(paymentsAgg._sum.amount ?? 0);
    const outstandingAmount = Math.max(0, totalReceivable - totalPaid);
    const advanceAmount = Math.max(0, totalPaid - totalReceivable);

    const [exportList, payments] = await Promise.all([
      this.exports.findMany({ customerId: id, page: query.page, limit: query.limit }),
      this.prisma.customerPayment.findMany({
        where: { customerId: id },
        orderBy: { paidAt: 'desc' },
      }),
    ]);

    return {
      ...customer,
      openingDebt,
      openingDebtNote: customer.openingDebtNote,
      totalPurchased,
      totalPaid,
      outstandingAmount,
      advanceAmount,
      invoices: exportList.data,
      payments: payments.map(p => ({
        id: p.id,
        amount: Number(p.amount),
        note: p.note,
        paidAt: p.paidAt,
        invoiceId: p.invoiceId,
        createdBy: p.createdBy,
        reversedAt: p.reversedAt,
        reversedBy: p.reversedBy,
        reversalReason: p.reversalReason,
      })),
      meta: { page: query.page, total: exportList.meta.total, totalPages: exportList.meta.totalPages },
    };
  }

  async addPayment(customerId: string, input: CustomerPaymentInput, actorId: string) {
    const amount = new Prisma.Decimal(input.amount);
    if (amount.lte(0)) throw new BadRequestException('Số tiền thu phải lớn hơn 0');
    if (input.paidAt && new Date(input.paidAt).getTime() > Date.now()) throw new BadRequestException('Ngày thu không được ở tương lai');

    const customer = await this.prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) throw new NotFoundException('Khách hàng không tồn tại');
    if (customer.archived) throw new BadRequestException('Khách hàng đã ngừng sử dụng');

    await this.prisma.$transaction(async tx => {
      const existing = await tx.customerPayment.findFirst({
        where: { customerId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) {
        if (!existing.amount.eq(amount)) throw new ConflictException('Mã giao dịch đã dùng cho khoản thu khác');
        return;
      }
      await tx.customerPayment.create({
        data: {
          customerId,
          amount,
          idempotencyKey: input.idempotencyKey,
          note: input.note?.trim() || null,
          ...(input.paidAt ? { paidAt: new Date(input.paidAt) } : {}),
          invoiceId: input.invoiceId || null,
          createdBy: actorId,
        },
      });
    });

    return this.detail(customerId, { page: 1, limit: 10 });
  }

  async reversePayment(customerId: string, paymentId: string, input: CustomerReversalInput, actorId: string) {
    if (!input.reason.trim()) throw new BadRequestException('Cần lý do hoàn/đảo khoản thu');

    await this.prisma.$transaction(async tx => {
      const payment = await tx.customerPayment.findFirst({
        where: { id: paymentId, customerId },
      });
      if (!payment) throw new NotFoundException('Khoản thu không tồn tại');
      if (payment.reversedAt) return;

      await tx.customerPayment.update({
        where: { id: paymentId },
        data: {
          reversedAt: new Date(),
          reversedBy: actorId,
          reversalReason: input.reason.trim(),
        },
      });
    });

    return this.detail(customerId, { page: 1, limit: 10 });
  }
}
