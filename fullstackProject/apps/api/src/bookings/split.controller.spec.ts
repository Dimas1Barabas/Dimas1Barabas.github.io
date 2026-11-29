import { SplitController } from './split.controller';
import { SplitService } from './split.service';
import type { AuthUser } from '../auth/auth-user';

/** тонкий контроллер: проверяем делегирование сервису долей */

const user: AuthUser = {
  id: 'user-1',
  email: 'dmitry@example.com',
  name: 'Дмитрий',
  role: 'user',
};

function makeController() {
  const split = {
    createShares: jest.fn(),
    listShares: jest.fn(),
    previewByCode: jest.fn(),
    payShare: jest.fn(),
    ticketsByCode: jest.fn(),
  };
  const controller = new SplitController(split as unknown as SplitService);
  return { controller, split };
}

describe('SplitController: делегирование сервису долей', () => {
  it('POST /bookings/:id/shares — тело и владелец из JWT', async () => {
    const { controller, split } = makeController();
    const dto = {
      shares: [
        { seats: ['5-7'], payerName: 'Аня' },
        { seats: ['5-8'], payerName: 'Борис' },
      ],
    };
    await controller.createShares('booking-1', dto, { user });

    expect(split.createShares).toHaveBeenCalledWith('booking-1', user, dto);
  });

  it('GET /bookings/:id/shares — панель владельцу', async () => {
    const { controller, split } = makeController();
    await controller.listShares('booking-1', { user });

    expect(split.listShares).toHaveBeenCalledWith('booking-1', user);
  });

  it('публичные маршруты кода: превью, оплата, билеты', async () => {
    const { controller, split } = makeController();
    await controller.preview('ABC234');
    await controller.pay('ABC234');
    await controller.tickets('ABC234');

    expect(split.previewByCode).toHaveBeenCalledWith('ABC234');
    expect(split.payShare).toHaveBeenCalledWith('ABC234');
    expect(split.ticketsByCode).toHaveBeenCalledWith('ABC234');
  });
});
