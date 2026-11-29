import {
  DefaultNamingStrategy,
  MigrationInterface,
  QueryRunner,
  Table,
  TableColumn,
  TableForeignKey,
  TableIndex,
  TableUnique,
} from "typeorm";

/**
 * «Скинулись» (этап 41): раздельная оплата одной брони по местам.
 *
 * booking_shares — доли брони: владелец делит PENDING_PAYMENT-бронь
 * между плательщиками (группа «Идём вместе» или вручную с экрана
 * оплаты), каждая доля — свои места, своя сумма (цена места × количество,
 * остаток чека — последней доле, чтобы суммы бились в total_rub) и свой
 * код-приглашение uq — ссылка /#/split/<код> платит долю без регистрации:
 * код и есть полномочие, как приглашение в группу. Статусная машина:
 * WAITING → PAID (оплата доли); реверсы — RELEASED (окно резерва истекло,
 * деньги вернулись плательщикам) и REFUNDED (воркер отказал в проведении
 * либо сага возврата). Оплачены все доли — бронь обычным путём уходит
 * в проведение: воркер про доли не знает вовсе.
 *
 * bookings.is_split — бронь платится долями: обычный pay() отказывает
 * 409 splitBooking, экран оплаты показывает панель долей вместо кнопки.
 */
export class AddBookingShares1795824000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.createTable(
      new Table({
        name: "booking_shares",
        columns: [
          { name: "id", type: "uuid", isPrimary: true, default: "gen_random_uuid()" },
          { name: "booking_id", type: "uuid" },
          { name: "seats", type: "jsonb" },
          { name: "amount_rub", type: "integer" },
          { name: "status", type: "varchar", length: "24", default: "'WAITING'" },
          { name: "payer_name", type: "varchar", length: "60" },
          { name: "code", type: "varchar", length: "6" },
          { name: "paid_at", type: "timestamptz", isNullable: true },
          { name: "created_at", type: "timestamp", default: "now()" },
        ],
        uniques: [
          new TableUnique({
            name: "uq_booking_shares_code",
            columnNames: ["code"],
          }),
        ],
        foreignKeys: [
          new TableForeignKey({
            name: naming.foreignKeyName(
              "booking_shares",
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

    // панель долей экрана оплаты: список по брони
    await queryRunner.createIndex(
      "booking_shares",
      new TableIndex({
        name: naming.indexName("booking_shares", ["booking_id"]),
        columnNames: ["booking_id"],
      }),
    );

    await queryRunner.addColumn(
      "bookings",
      new TableColumn({
        name: "is_split",
        type: "boolean",
        default: false,
      }),
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const naming = new DefaultNamingStrategy();

    await queryRunner.dropColumn("bookings", "is_split");

    await queryRunner.dropIndex(
      "booking_shares",
      naming.indexName("booking_shares", ["booking_id"]),
    );
    await queryRunner.dropTable("booking_shares");
  }
}
