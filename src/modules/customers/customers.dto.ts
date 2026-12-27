import { PartialType } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsNotEmpty, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { ListUsersQueryDto } from '../users/dto/list-users-query.dto.js';
export class CustomerInput {
  @IsString() @IsNotEmpty() @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(20) phoneNumber?: string;
  @IsOptional() @IsString() @MaxLength(500) address?: string;
  @IsOptional() @IsNumber() @Min(0) openingDebt?: number;
  @IsOptional() @IsString() @MaxLength(500) openingDebtNote?: string;
}
export class CustomerUpdate extends PartialType(CustomerInput) {
  @IsOptional() @IsBoolean() archived?: boolean;
}
export class CustomerQuery extends ListUsersQueryDto {
  @IsOptional() @IsIn(['true', 'false']) debtOnly?: string;
  @IsOptional() @IsIn(['true', 'false', 'all']) archived?: string;
}

export class CustomerPaymentInput {
  @IsNotEmpty() amount!: number;
  @IsString() @IsNotEmpty() @MaxLength(100) idempotencyKey!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  @IsOptional() @IsString() paidAt?: string;
  @IsOptional() @IsString() invoiceId?: string;
}

export class CustomerReversalInput {
  @IsString() @IsNotEmpty() @MaxLength(500) reason!: string;
}

export class AdjustOpeningDebtInput {
  @IsIn(['SET', 'ADD']) mode!: 'SET' | 'ADD';
  @IsNumber() @Min(0) amount!: number;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}


