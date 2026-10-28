import { getModelToken } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { ContentService } from '../src/content/content.service';
import { ContentSettings } from '../src/content/content.schemas';
import { Harness, startHarness } from './helpers/harness';

describe('content calendar reminder (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('reminds once for a month that is not planned, however often the checks run', async () => {
    const { adminToken } = await h.createEnterprise('Reminder Co', ['content'], 'admin@reminder.test');
    const a = h.api(adminToken);
    const svc = h.app.get(ContentService);
    const settings = h.app.get<Model<ContentSettings>>(getModelToken(ContentSettings.name));
    await a.get('/content/settings').expect(200); // creates the settings
    await a.put('/content/settings').send({ calendarReminderDays: 28 }).expect(200); // the window is always open
    const count = async () => (await a.get('/notifications').expect(200)).body.items?.filter((n: any) => n.type === 'content.calendar_missing').length
      ?? (await a.get('/notifications').expect(200)).body.filter((n: any) => n.type === 'content.calendar_missing').length;

    const eid = (await settings.findOne({}).lean())!.enterpriseId;
    for (let i = 0; i < 4; i++) await svc.calendarReminder(eid, 'Asia/Kolkata'); // the hourly check, again and again
    expect(await count()).toBe(1);

    // a key from the old per-day scheme for the same month does not send it a second time
    const key = (await settings.findOne({}).lean())!.lastReminderKey!;
    await settings.updateOne({}, { lastReminderKey: `${key}:2000-01-01` });
    await svc.calendarReminder(eid, 'Asia/Kolkata');
    expect(await count()).toBe(1);

    // once the month is planned there is nothing to remind about; an unplanned next month would be reminded once more
    await settings.updateOne({}, { lastReminderKey: '1999-1' });
    await svc.calendarReminder(eid, 'Asia/Kolkata');
    expect(await count()).toBe(2);
  });
});
