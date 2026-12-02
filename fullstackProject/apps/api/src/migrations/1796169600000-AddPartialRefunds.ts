import {
  DefaultNamingStrategy,
  MigrationInterface,
  QueryRunner,
  Table,
  TableForeignKey,
  TableIndex,
} from "typeorm";

/**
 * Сдача мест (этап 42): частичный возврат подтверждённой брони.
 *
 * booking_refunds — запрос сдачи части мест: места (jsonb, подмножество
 * мест брони) и пропорциональный расклад денег на момент запроса —
 * «картные» через шлюз (amount_rub), возврат бонусов в ledger (bonus_back),
 * на гифт-карту (gift_back) и плановое гашение кэшбэка (cashback_back;
 * факт капитит баланс в вердикте). Статусная машина: PENDING → REFUNDED
 * (бронь худеет: места уходят, суммы уменьшаются) | FAILED («банк» отказал —
 * бронь цела, сдача повторяется). Идемпотентность ределивери — по статусу
 * строки. Индекс по booking_id — история возвратов брони и гвард
 * «один PENDING на бронь» (гонку двух сдач решает проверка в транзакции).
 */
export class AddPartialRefunds1796169600000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.createTable(
      new Table({
        name: "booking_refunds",
        columns: [
          { name: "id", type: "uuid", isPrimary: true, default: "gen_random_uuid()" },
          { name: "booking_id", type: "uuid" },
          { name: "seats", type: "jsonb" },
          { name: "amount_rub", type: "integer" },
          { name: "bonus_back", type: "integer", default: 0 },
          { name: "gift_back", type: "integer", default: 0 },
          { name: "cashback_back", type: "integer", default: 0 },
          { name: "status", type: "varchar", length: "24", default: "'PENDING'" },
          { name: "message", type: "text", isNullable: true },
          { name: "processed_by", type: "varchar", length: "64", isNullable: true },
          { name: "processed_at", type: "timestamptz", isNullable: true },
          { name: "created_at", type: "timestamp", default: "now()" },
        ],
        foreignKeys: [
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_refunds",
              ["booking_id"],
              "bookings",
              ["id"],
            ),
            columnNames: ["booking_id"],
            referencedTableName: "bookings",
            referencedColumnNames: ["id"],
          }),
        ],
      }),
    );

    // история возвратов брони + гвард одного PENDING на бронь
    await queryRunner.createIndex(
      "booking_refunds",
      new TableIndex({
        name: naming.indexName("booking_refunds", ["booking_id"]),
        columnNames: ["booking_id"],
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.dropIndex(
      "booking_refunds",
      naming.indexName("booking_refunds", ["booking_id"]),
    );
    await queryRunner.dropTable("booking_refunds");
  }
}
