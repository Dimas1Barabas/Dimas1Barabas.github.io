import {
  DefaultNamingStrategy,
  MigrationInterface,
  QueryRunner,
  Table,
  TableForeignKey,
  TableIndex,
} from "typeorm";

/**
 * Перенос на другой сеанс (этап 43): подтверждённая бронь переезжает
 * на другой сеанс того же фильма.
 *
 * booking_transfers — запрос переноса: места (jsonb), раскладка дельты
 * цены на момент запроса (new_total_rub, delta_rub со знаком; доплата
 * pay_rub «картой» либо возвраты money/bonus/gift_back пропорционально
 * источникам чека) и оба сеанса — from_session_id / to_session_id.
 * Статусная машина: PENDING → SETTLED (бронь переехала: session_id и
 * занятость мест переключены, суммы сверстаны) | FAILED («банк» отказал
 * или места на целевом сеансе успели занять — бронь остаётся на месте).
 * Идемпотентность ределивери — по статусу строки. Индекс по booking_id —
 * история переносов брони и гвард «один PENDING на бронь» (гонку двух
 * запросов решает проверка в транзакции).
 */
export class AddBookingTransfers1796256000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.createTable(
      new Table({
        name: "booking_transfers",
        columns: [
          { name: "id", type: "uuid", isPrimary: true, default: "gen_random_uuid()" },
          { name: "booking_id", type: "uuid" },
          { name: "from_session_id", type: "uuid" },
          { name: "to_session_id", type: "uuid" },
          { name: "seats", type: "jsonb" },
          { name: "new_total_rub", type: "integer" },
          { name: "delta_rub", type: "integer" },
          { name: "pay_rub", type: "integer", default: 0 },
          { name: "money_back_rub", type: "integer", default: 0 },
          { name: "bonus_back_rub", type: "integer", default: 0 },
          { name: "gift_back_rub", type: "integer", default: 0 },
          { name: "status", type: "varchar", length: "24", default: "'PENDING'" },
          { name: "message", type: "text", isNullable: true },
          { name: "processed_by", type: "varchar", length: "64", isNullable: true },
          { name: "processed_at", type: "timestamptz", isNullable: true },
          { name: "created_at", type: "timestamp", default: "now()" },
        ],
        foreignKeys: [
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_transfers",
              ["booking_id"],
              "bookings",
              ["id"],
            ),
            columnNames: ["booking_id"],
            referencedTableName: "bookings",
            referencedColumnNames: ["id"],
          }),
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_transfers",
              ["from_session_id"],
              "sessions",
              ["id"],
            ),
            columnNames: ["from_session_id"],
            referencedTableName: "sessions",
            referencedColumnNames: ["id"],
          }),
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_transfers",
              ["to_session_id"],
              "sessions",
              ["id"],
            ),
            columnNames: ["to_session_id"],
            referencedTableName: "sessions",
            referencedColumnNames: ["id"],
          }),
        ],
      }),
    );

    // история переносов брони + гвард одного PENDING на бронь
    await queryRunner.createIndex(
      "booking_transfers",
      new TableIndex({
        name: naming.indexName("booking_transfers", ["booking_id"]),
        columnNames: ["booking_id"],
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.dropIndex(
      "booking_transfers",
      naming.indexName("booking_transfers", ["booking_id"]),
    );
    await queryRunner.dropTable("booking_transfers");
  }
}
