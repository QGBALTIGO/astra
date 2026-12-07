import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCreate = vi.hoisted(() => vi.fn());
const mockFind = vi.hoisted(() => vi.fn());
const mockRecordPayment = vi.hoisted(() => vi.fn());
const mockRecordExpense = vi.hoisted(() => vi.fn());
const mockRecentExpenses = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockExpenseIdentity = vi.hoisted(() => vi.fn());
const mockBroadcast = vi.hoisted(() => vi.fn());
const mockAccount = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock('../db/repositories/customer-accounts.js', () => ({
  customerAccountsRepo: { getByDataUserId: mockAccount },
}));

vi.mock('../db/repositories/finance-obligations.js', () => ({
  FinanceObligationsRepository: class {
    createOrFind = mockCreate;
    find = mockFind;
    recordPayment = mockRecordPayment;
  },
}));

vi.mock('../db/repositories/expenses.js', () => ({
  ExpensesRepository: class {
    constructor(userId: string) {
      mockExpenseIdentity(userId);
    }
    createFromChannel = mockRecordExpense;
    list = mockRecentExpenses;
  },
}));

vi.mock('../ws/server.js', () => ({
  wsGateway: { broadcast: mockBroadcast },
}));

import {
  parseBrlCents,
  parseChannelExpense,
  expenseContinuationText,
  parseFinancingIntent,
  tryExpenseRecordChannelReply,
  tryFinancingChannelReply,
} from './finance-routing.js';
describe('short expense continuations', () => {
  const base = {
    platform: 'whatsapp' as const,
    platformChatId: 'synthetic-chat',
    metadata: {
      isGroup: false,
      astraRecentReceipts: [
        { action: 'assinatura', facts: 'Plano fictício' },
        { action: 'Despesa registrada', facts: 'Suco fictício' },
      ],
    },
  };
  it.each(['whatsapp', 'telegram'] as const)(
    'continues the latest expense across another domain on %s',
    (platform) => {
      const text = 'E mais R$ 4,60 de guardanapos Ensaio Bambu na lanchonete.';
      const message = {
        ...base,
        platform,
        text,
        metadata: { ...base.metadata, chatType: 'private' },
      };
      expect(expenseContinuationText(message)).toBe(
        'Gastei R$ 4,60 de guardanapos Ensaio Bambu na lanchonete.'
      );
      expect(parseChannelExpense(expenseContinuationText(message))).toMatchObject({
        amountCents: 460,
        category: 'shopping',
      });
    }
  );
  it.each(['Entrada registrada', 'Valor a pagar registrado', 'Valor a receber registrado'])(
    'does not change an income or pending continuation into a paid expense: %s',
    (action) => {
      const text = 'E mais R$ 4,60 de guardanapos';
      expect(
        expenseContinuationText({
          ...base,
          text,
          metadata: {
            ...base.metadata,
            astraRecentReceipts: [
              { action, facts: 'outro movimento' },
              ...base.metadata.astraRecentReceipts,
            ],
          },
        })
      ).toBe(text);
    }
  );
  it.each([
    'E mais R$ 4,60 de guardanapos?',
    'E mais R$ 4,60 de guardanapos amanhã.',
    'E mais R$ 4,60 de assinatura mensal.',
    'E mais R$ 4,60 de guardanapos, mas não anote.',
  ])('does not turn a question, future bill or negation into a new expense: %s', (text) =>
    expect(expenseContinuationText({ ...base, text })).toBe(text)
  );
  it('requires an actual private expense receipt instead of guessing from a bare amount', () => {
    const text = 'E mais R$ 4,60 de guardanapos';
    expect(expenseContinuationText({ ...base, text, metadata: { isGroup: false } })).toBe(text);
    expect(
      expenseContinuationText({ ...base, text, metadata: { ...base.metadata, isGroup: true } })
    ).toBe(text);
  });
});

const message = {
  id: 'wa-msg-123',
  channelPluginId: 'channel.whatsapp',
  platformChatId: '5521997557364',
  text: 'O valor do carro é 72 mil, já foi pago 930, vai registrando e dando baixa todo mês',
};

const startingBalance = {
  id: 'fin-1',
  name: 'carro',
  principalCents: 7_200_000,
  paidCents: 93_000,
  remainingCents: 7_107_000,
};

describe('Finance requests without Groq token usage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({ created: true, balance: startingBalance });
    mockFind.mockResolvedValue(startingBalance);
    mockRecordPayment.mockResolvedValue({
      status: 'recorded',
      payment: { id: 'payment-1', amountCents: 47_000, expenseId: 'expense-1' },
      balance: {
        ...startingBalance,
        paidCents: 140_000,
        remainingCents: 7_060_000,
      },
    });
  });

  it.each([
    ['72 mil', '72', 'mil', 7_200_000],
    ['72.000', '72.000', undefined, 7_200_000],
    ['470,50', '470,50', undefined, 47_050],
    ['1.230,10', '1.230,10', undefined, 123_010],
  ])('parses BRL format %s using integer cents', (_, value, unit, expected) => {
    expect(parseBrlCents(value!, unit)).toBe(expected);
  });

  it('understands the user car-financing message exactly', () => {
    expect(parseFinancingIntent(message.text)).toEqual({
      kind: 'create',
      name: 'carro',
      principalCents: 7_200_000,
      openingCents: 93_000,
    });
  });

  it('records an opening balance without reporting it as a new expense', async () => {
    const result = await tryFinancingChannelReply(message, 'whatsapp:5521997557364');
    expect(mockCreate).toHaveBeenCalledWith('carro', 7_200_000, 93_000);
    expect(mockRecordPayment).not.toHaveBeenCalled();
    expect(result).toContain('✅ *Financiamento registrado*\n\n');
    expect(result).toMatch(/• \*Total:\* R\$\s72\.000,00/);
    expect(result).toMatch(/• \*Falta pagar:\* R\$\s71\.070,00/);
    expect(result).toContain('não darei baixa automaticamente');
    expect(result).not.toContain(startingBalance.id);
  });

  it('queries persisted balance without a new expense', async () => {
    const result = await tryFinancingChannelReply(
      { ...message, text: 'Quanto falta pagar do carro?' },
      'whatsapp:5521997557364'
    );
    expect(mockFind).toHaveBeenCalledWith('carro');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(result).toContain('📊 *Saldo do financiamento*\n\n');
    expect(result).toMatch(/• \*Falta pagar:\* R\$\s71\.070,00/);
  });

  it('records only confirmed payments, once per incoming message id', async () => {
    const result = await tryFinancingChannelReply(
      { ...message, text: 'Paguei mais R$ 470 do carro' },
      'whatsapp:5521997557364'
    );
    expect(mockRecordPayment).toHaveBeenCalledWith(
      'carro',
      47_000,
      expect.stringMatching(/^[a-f0-9]{64}$/),
      undefined
    );
    expect(result).toContain('✅ *Pagamento registrado*\n\n');
    expect(result).toMatch(/• \*Valor:\* R\$\s470,00/);
    expect(result).toMatch(/• \*Falta pagar:\* R\$\s70\.600,00/);
  });

  it.each([
    'Não paguei 470 do carro.',
    'Você sabe se eu paguei 470 do carro?',
    'Paguei 470 do carro?',
    'Paguei 470 do carro, quer dizer, foram 370.',
    'Paguei 470 do carro e não registre nada',
    'Minha irmã disse: “paguei 470 do carro”.',
    'Paguei 470 do carro. Não registre ainda.',
    'Se o valor do carro é 72 mil, já foi pago 930, qual seria o saldo?',
    'O valor do carro é 72 mil, já foi pago 930, mas isso é só um exemplo.',
  ])(
    'handles an unconfirmed financing statement without writing or handing it to a model: %s',
    async (text) => {
      const reply = await tryFinancingChannelReply({ ...message, text }, 'whatsapp:fixture');
      expect(mockCreate).not.toHaveBeenCalled();
      expect(mockRecordPayment).not.toHaveBeenCalled();
      expect(reply).toContain('Nenhuma alteração');
    }
  );

  it.each([
    ['Paguei 1 real do carro', 100],
    ['Paguei 20 reais do carro', 2000],
  ])(
    'recognizes singular and plural BRL on a completed financing payment: %s',
    (text, amountCents) => {
      expect(parseFinancingIntent(text)).toEqual({ kind: 'payment', name: 'carro', amountCents });
    }
  );

  it('does not process hypothetical payments or ambiguous statements', async () => {
    for (const text of [
      'Vou pagar R$ 470 do carro no mês que vem',
      'Preciso pagar 470 do carro',
      'O valor do carro é 72 mil',
      'Oi, tudo bem?',
    ]) {
      expect(await tryFinancingChannelReply({ ...message, text }, 'whatsapp:other')).toBeNull();
    }
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRecordPayment).not.toHaveBeenCalled();
  });

  it.each([
    'Paguei 28 mil já do carro, debita lá',
    'Não, do parcelamento do carro',
    'Já paguei 28 mil no total do carro',
    'Paguei metade da parcela',
  ])('clarifies %s before any financing or expense mutation', async (text) => {
    const reply = await tryFinancingChannelReply({ ...message, text }, 'whatsapp:fixture');
    expect(reply).toMatch(/confirm|total|nome do financiamento/i);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockRecordPayment).not.toHaveBeenCalled();
    expect(parseChannelExpense(text)).toBeNull();
    const expenseReply = await tryExpenseRecordChannelReply(
      { ...message, text, timestamp: new Date('2026-11-20T01:54:00Z') },
      'whatsapp:fixture'
    );
    expect(expenseReply).toEqual(reply);
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('records an explicitly completed payment today using the original message time', async () => {
    const timestamp = new Date('2026-11-20T01:54:00Z');
    const reply = await tryFinancingChannelReply(
      { ...message, text: 'Já paguei 500 hoje do carro', timestamp },
      'whatsapp:fixture'
    );
    expect(mockRecordPayment).toHaveBeenCalledWith('carro', 50000, expect.any(String), timestamp);
    expect(mockRecordExpense).not.toHaveBeenCalled();
    expect(reply).toContain('Pagamento registrado');
  });

  it('never calls a changed replay a successful payment', async () => {
    mockRecordPayment.mockResolvedValueOnce({ status: 'conflict', balance: startingBalance });
    const reply = await tryFinancingChannelReply(
      { ...message, text: 'Paguei 500 do carro' },
      'whatsapp:fixture'
    );
    expect(reply).toContain('não registrei outro valor');
    expect(reply).not.toContain('✅');
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('never confirms a payment when Postgres refuses to save it', async () => {
    mockRecordPayment.mockRejectedValueOnce(new Error('database confidential error'));
    const result = await tryFinancingChannelReply(
      { ...message, text: 'Paguei 470 do carro' },
      'whatsapp:5521997557364'
    );
    expect(result).toContain('Nenhum novo pagamento foi confirmado');
    expect(result).not.toContain('confidential');
  });

  it('does not double-book a replayed payment', async () => {
    mockRecordPayment.mockResolvedValueOnce({ status: 'duplicate', balance: startingBalance });
    const result = await tryFinancingChannelReply(
      { ...message, text: 'Paguei 470 do carro' },
      'whatsapp:5521997557364'
    );
    expect(result).toContain('✅ *Pagamento já registrado*');
    expect(result).toContain('Não dupliquei a despesa');
    expect(result).not.toContain('• *Valor:*');
  });

  it('refuses payments greater than the remaining balance', async () => {
    mockRecordPayment.mockResolvedValueOnce({ status: 'exceeds', balance: startingBalance });
    const result = await tryFinancingChannelReply(
      { ...message, text: 'Paguei 72000 do carro' },
      'whatsapp:5521997557364'
    );
    expect(result).toContain('Nenhum valor foi alterado');
  });
});

describe('Completed channel expenses without a language model', () => {
  const expenseMessage = {
    ...message,
    text: 'Acabei de gastar 36,39 no meu almoço',
    timestamp: new Date(2026, 10, 10, 12, 18),
  };
  const stored = {
    id: 'exp-channel-1',
    amount: 36.39,
    currency: 'BRL',
    category: 'food',
    description: 'meu almoço',
    date: '2026-11-10',
    transactionType: 'expense',
    status: 'settled',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRecordExpense.mockResolvedValue({ expense: stored, created: true });
    mockRecentExpenses.mockResolvedValue([]);
  });

  it('recognizes the clear petrol payment but does not guess a financing down-payment', () => {
    expect(parseChannelExpense('Paguei 470 de gasolina')).toEqual({
      amountCents: 47000,
      description: 'gasolina',
      category: 'transport',
    });
    expect(parseChannelExpense('Paguei 470 de entrada')).toBeNull();
    expect(parseChannelExpense('A Gabrieli merece Pix de 100 reais?')).toBeNull();
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it.each([
    ['Paguei meu aluguel, 1300', 130000, 'aluguel', 'housing'],
    ['Paguei o aluguel R$ 1.300,50', 130050, 'aluguel', 'housing'],
    ['Paguei minha internet: 120 reais', 12000, 'internet', 'utilities'],
    ['Gastei no mercado, 85,50', 8550, 'no mercado', 'food'],
    ['Acabei de pagar a luz 99,90', 9990, 'luz', 'utilities'],
  ])(
    'accepts an explicit item before the amount without a model: %s',
    (text, amountCents, description, category) => {
      expect(parseChannelExpense(text)).toEqual({ amountCents, description, category });
    }
  );

  it.each([
    'Paguei meu aluguel, 1300?',
    'Não paguei meu aluguel, 1300',
    'Paguei meu aluguel, 1300 amanhã',
    'Paguei meu aluguel e internet, 1300',
    'Paguei meu aluguel, 1300 e 50 de luz',
    'Paguei meu aluguel, 1300,50,20',
    'Paguei meu aluguel, 0',
    'Paguei meu aluguel, -1300',
    'Paguei meu aluguel, 1300 dólares',
    'Paguei meu aluguel de exemplo, 1300',
    'Paguei a parcela do aluguel, 1300',
    'Paguei a entrada do aluguel, 1300',
    'Paguei o financiamento, 1300',
    'Paguei o aluguel, 1300, não registre',
  ])('does not automatically write uncertain item-first statements: %s', (text) => {
    expect(parseChannelExpense(text)).toBeNull();
  });

  it('records a completed rent statement through the existing idempotent ledger path', async () => {
    mockRecordExpense.mockImplementationOnce(async (input) => ({
      expense: { ...stored, ...input },
      created: true,
    }));
    const reply = await tryExpenseRecordChannelReply(
      { ...expenseMessage, text: 'Paguei meu aluguel, 1300' },
      'whatsapp:sender-a'
    );
    expect(mockRecordExpense).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        amount: 1300,
        category: 'housing',
        description: 'aluguel',
        currency: 'BRL',
        source: 'channel',
      }),
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(reply).toContain('✅ *Despesa registrada*');
    expect(reply).toMatch(/R\$\s1\.300,00/);
  });

  it('parses the exact failed lunch message as integer BRL cents', () => {
    expect(parseChannelExpense(expenseMessage.text)).toEqual({
      amountCents: 3639,
      description: 'meu almoço',
      category: 'food',
    });
  });

  it.each([
    ['Gastei R$ 36,39 no almoço.', 3639, 'almoço', 'food'],
    ['Acabei de gastar 1 real', 100, 'Despesa', 'other'],
    ['Acabei de pagar 20 reais', 2000, 'Despesa', 'other'],
    ['Gastei 20 reais', 2000, 'Despesa', 'other'],
    ['Paguei R$ 1', 100, 'Despesa', 'other'],
    ['Gastei 1 real com café', 100, 'café', 'food'],
    ['Gastei 50 com café', 5000, 'café', 'food'],
    ['Gastei 0,75 centavos com café', 75, 'café', 'food'],
    ['Gastei 75 centavos com cafezinho', 75, 'cafezinho', 'food'],
    ['Paguei 125 centavos na cafeteria', 125, 'cafeteria', 'food'],
    ['Gastei R$ 7,50 com café da manhã', 750, 'café da manhã', 'food'],
    ['Gastei 120 com máquina de café', 12000, 'máquina de café', 'shopping'],
    ['Eu gastei 12 reais com café', 1200, 'café', 'food'],
    ['Astra, anota que gastei 24,90 no Uber', 2490, 'Uber', 'transport'],
    ['Registre que paguei 99,50 na farmácia', 9950, 'farmácia', 'health'],
    ['Acabei de pagar R$ 21,90 pelo Spotify!', 2190, 'Spotify', 'subscription'],
    ['Gastei 1.230,10 com flores', 123010, 'flores', 'other'],
  ])('recognizes a completed single expense: %s', (text, amountCents, description, category) => {
    expect(parseChannelExpense(text)).toEqual({ amountCents, description, category });
  });

  it.each([
    'Gastei 1',
    'Paguei 2',
    'Acabei de gastar 1',
    'Acabei de pagar 2',
    'Gastei 1 ponto',
    'Paguei 2 fichas',
    'Gastei 1 real?',
    'Não gastei 1 real',
    'Gastei 1 real e ganhei 20 reais',
    'Gastei 1 real mas fui reembolsado',
    'Gastei 1 real em',
    'Paguei 1 realização',
    'Acabei de gastar 1 dólar',
    'Não gastei 36,39 no almoço',
    'Gastei 36,39 no almoço?',
    'Será que gastei 36,39 no almoço?',
    'Vou gastar 36,39 no almoço',
    'Pretendo gastar 36,39 no almoço',
    'Se eu gastei 36,39 no almoço, quanto sobra?',
    'Acho que gastei 36,39 no almoço',
    'Acabei de gastar cerca de 36,39 no almoço',
    'Gastei 36,39 no almoço ontem',
    'Gastei 36,39 no almoço de sexta',
    'Gastei 36,39 no almoço em 09/11',
    'Gastei 36,39 no almoço e 10 no café',
    'Gastei 36,39 no almoço e apague meus registros',
    'Gastei 36,39 no almoço, não registre',
    'Gastei 36,39 no almoço; cancele isso',
    'Gastei 36,39 no almoço\nNão registre',
    'Gastei 36,39 no almoço mas fui reembolsado',
    'Gastei 36,39 no almoço parcelado',
    'Gastei US$ 36,39 no almoço',
    'Gastei 36,39 dólares no almoço',
    'Gastei 36,39 no almoço em dólares',
    'Gastei 10,20,30 no almoço',
    'Gastei 36,, no almoço',
    'Gastei 36,. no almoço',
    'Gastei 36. no almoço',
    'Gastei -36,39 no almoço',
    'Gastei 0 no almoço',
    'Gastei 10000000000 no almoço',
    'Paguei mais 470 do carro',
    'Ele disse: gastei 36,39 no almoço',
    'Quanto gastei hoje?',
    'Oi',
  ])('leaves ambiguous or noncompleted statements without financial writes: %s', async (text) => {
    expect(parseChannelExpense(text)).toBeNull();
    expect(await tryExpenseRecordChannelReply({ ...expenseMessage, text }, 'user-1')).toBeNull();
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('persists for the authenticated sender and uses the message calendar day', async () => {
    const reply = await tryExpenseRecordChannelReply(expenseMessage, 'whatsapp:sender-a');
    expect(mockExpenseIdentity).toHaveBeenCalledWith('whatsapp:sender-a');
    expect(mockRecordExpense).toHaveBeenCalledWith(
      {
        date: '2026-11-10',
        amount: 36.39,
        currency: 'BRL',
        category: 'food',
        description: 'meu almoço',
        source: 'channel',
      },
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(reply).toContain('✅ *Despesa registrada*\n\n');
    expect(reply).toMatch(/• \*Valor:\* R\$\s36,39/);
    expect(reply).toContain('• *Descrição:* meu almoço');
    expect(reply).toContain('• *Categoria:* Alimentação');
    expect(reply).toContain('• *Data:* 10/11/2026');
    expect(reply).not.toContain(stored.id);
    expect(mockBroadcast).toHaveBeenCalledWith('data:changed', {
      entity: 'expense',
      action: 'created',
      id: stored.id,
    });
  });

  it('keeps a bare completed expense on the established provider-key path', async () => {
    mockRecordExpense.mockImplementationOnce(async (input) => ({
      expense: { ...stored, ...input },
      created: true,
    }));
    const reply = await tryExpenseRecordChannelReply(
      { ...expenseMessage, text: 'Acabei de gastar 1 real' },
      'whatsapp:sender-a'
    );
    expect(mockExpenseIdentity).toHaveBeenCalledWith('whatsapp:sender-a');
    expect(mockRecordExpense).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: 1, description: 'Despesa', category: 'other' }),
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    expect(reply).toContain('✅ *Despesa registrada*');
    expect(reply).toContain('• *Valor:* R$ 1,00');
    expect(reply).toContain('• *Descrição:* Despesa');
  });

  it('keeps a late-night WhatsApp expense on the customer calendar day', async () => {
    mockAccount.mockResolvedValueOnce({ timeZone: 'America/Campo_Grande' });
    await tryExpenseRecordChannelReply(
      { ...expenseMessage, timestamp: new Date('2026-11-11T02:00:00Z') },
      'whatsapp:5511999990101'
    );
    expect(mockRecordExpense).toHaveBeenCalledWith(
      expect.objectContaining({ date: '2026-11-10' }),
      expect.any(String)
    );
  });

  it('uses the category and status corrected in the portal when an old provider message replays', async () => {
    mockRecordExpense.mockResolvedValueOnce({
      expense: {
        ...stored,
        categoryName: 'Restaurantes',
        transactionType: 'expense',
        status: 'pending',
      },
      created: false,
    });
    const reply = await tryExpenseRecordChannelReply(expenseMessage, 'user-a');
    expect(reply).toContain('Restaurantes');
    expect(reply).toContain('⏳ *Valor a pagar já registrado*');
    expect(reply).toContain('• *Vencimento:* 10/11/2026');
    expect(reply).not.toContain('Despesa registrada');
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('scopes the replay key to user, channel, chat and message ID', async () => {
    await tryExpenseRecordChannelReply(expenseMessage, 'user-a');
    await tryExpenseRecordChannelReply({ ...expenseMessage }, 'user-a');
    await tryExpenseRecordChannelReply({ ...expenseMessage, id: 'different-message' }, 'user-a');
    await tryExpenseRecordChannelReply(expenseMessage, 'user-b');
    await tryExpenseRecordChannelReply(
      { ...expenseMessage, platformChatId: 'other-chat' },
      'user-a'
    );
    await tryExpenseRecordChannelReply(
      { ...expenseMessage, channelPluginId: 'channel.telegram' },
      'user-a'
    );
    const keys = mockRecordExpense.mock.calls.map((call) => call[1]);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set([keys[0], ...keys.slice(2)]).size).toBe(5);
  });

  it('confirms the persisted record on replay without a second creation notification', async () => {
    mockRecordExpense.mockResolvedValueOnce({ expense: stored, created: false });
    const reply = await tryExpenseRecordChannelReply(expenseMessage, 'user-a');
    expect(reply).toContain('✅ *Despesa já registrada*\n\n');
    expect(reply).toMatch(/• \*Valor:\* R\$\s36,39/);
    expect(reply).toContain('• *Categoria:* Alimentação');
    expect(reply).toContain('• *Data:* 10/11/2026');
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('presents the persisted value and date instead of inferring them from a replayed message', async () => {
    mockRecordExpense.mockResolvedValueOnce({
      expense: {
        ...stored,
        amount: 45.75,
        description: 'Reembolso corrigido',
        date: '2026-11-09',
        categoryName: 'Reembolsos',
        transactionType: 'income',
      },
      created: false,
    });
    const reply = await tryExpenseRecordChannelReply(expenseMessage, 'user-a');
    expect(reply).toContain('✅ *Entrada já registrada*');
    expect(reply).toMatch(/• \*Valor:\* R\$\s45,75/);
    expect(reply).toContain('• *Descrição:* Reembolso corrigido');
    expect(reply).toContain('• *Categoria:* Reembolsos');
    expect(reply).toContain('• *Data:* 09/11/2026');
    expect(reply).not.toContain('36,39');
    expect(reply).not.toContain('10/11/2026');
    expect(mockRecordExpense).toHaveBeenCalledTimes(1);
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    { userId: '', changes: {} },
    { userId: 'user-a', changes: { id: '' } },
    { userId: 'user-a', changes: { channelPluginId: '' } },
    { userId: 'user-a', changes: { platformChatId: '' } },
    { userId: 'user-a', changes: { timestamp: new Date(NaN) } },
  ])('requires authenticated channel context before writing: %j', async ({ userId, changes }) => {
    const reply = await tryExpenseRecordChannelReply({ ...expenseMessage, ...changes }, userId);
    expect(reply).toContain('O registro não foi iniciado');
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('does not confirm a saving error or expose its private details', async () => {
    mockRecordExpense.mockRejectedValueOnce(new Error('confidential database detail'));
    const reply = await tryExpenseRecordChannelReply(expenseMessage, 'user-a');
    expect(reply).toContain('Não consegui confirmar o registro');
    expect(reply).not.toContain('confidential');
    expect(reply).not.toContain('Despesa registrada');
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it('still acknowledges a committed expense when UI notification fails', async () => {
    mockBroadcast.mockImplementationOnce(() => {
      throw new Error('socket failed');
    });
    expect(await tryExpenseRecordChannelReply(expenseMessage, 'user-a')).toContain(
      '✅ *Despesa registrada*'
    );
  });
});

describe('Repeated expense confirmation before adding a separate row', () => {
  const message = {
    id: 'repeat-expense-one',
    channelPluginId: 'channel.whatsapp',
    platformChatId: 'chat-duplicate-test',
    text: 'Gastei 1 real no dinheiro',
    timestamp: new Date('2026-11-11T16:00:00Z'),
  };
  const customer = 'whatsapp:dedup-test';
  const stored = {
    id: 'expense-existing',
    amount: 1,
    currency: 'BRL',
    category: 'other',
    description: 'dinheiro',
    date: '2026-11-11',
    source: 'channel',
    createdAt: new Date(),
    transactionType: 'expense',
    status: 'settled',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRecentExpenses.mockResolvedValue([]);
    mockRecordExpense.mockResolvedValue({ expense: stored, created: true });
  });

  it('recognizes an identical recent record but does not create a duplicate', async () => {
    mockRecentExpenses.mockResolvedValueOnce([stored]);
    const result = await tryExpenseRecordChannelReply(message, customer);
    expect(result).toContain('mesmo gasto ou outro');
    expect(result).toMatch(/R\$\s1,00/);
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('accepts explicitly another expense one time, using the confirmation message ID', async () => {
    mockRecentExpenses.mockResolvedValueOnce([stored]);
    await tryExpenseRecordChannelReply(message, customer);
    const result = await tryExpenseRecordChannelReply(
      { ...message, id: 'reply-outro', text: 'Outro' },
      customer
    );
    expect(result).toContain('✅ *Despesa registrada*');
    expect(mockRecordExpense).toHaveBeenCalledTimes(1);
    expect(mockRecordExpense).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 1, description: 'dinheiro' }),
      expect.stringMatching(/^[a-f0-9]{64}$/)
    );
    const again = await tryExpenseRecordChannelReply(
      { ...message, id: 'reply-outro-2', text: 'Outro' },
      customer
    );
    expect(again).toBeNull();
  });

  it('does not create another row when the user confirms it is the same expense', async () => {
    mockRecentExpenses.mockResolvedValueOnce([stored]);
    await tryExpenseRecordChannelReply(message, customer);
    const result = await tryExpenseRecordChannelReply(
      { ...message, id: 'reply-same', text: 'O mesmo' },
      customer
    );
    expect(result).toContain('sem criar outro');
    expect(mockRecordExpense).not.toHaveBeenCalled();
  });

  it('allows separate real expenses with the same amount and a different purpose', async () => {
    mockRecentExpenses.mockResolvedValueOnce([{ ...stored, description: 'café' }]);
    const result = await tryExpenseRecordChannelReply(
      { ...message, id: 'distinct-purpose' },
      customer
    );
    expect(result).toContain('✅ *Despesa registrada*');
    expect(mockRecordExpense).toHaveBeenCalledTimes(1);
  });
});
