// Checks for the text read-messages shows for WhatsApp's interactive messages
// (server/utils/whatsapp-interactive.ts): buttons, lists, templates, native-flow
// interactive messages, and the replies to them.
//
//   pnpm test:interactive
//
// Node loads the .ts module directly (type stripping, Node >= 22.18); it imports
// nothing, for this reason.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { interactivePreview, viewOnceInteractive } from '../server/utils/whatsapp-interactive.ts'

test('buttonsMessage: question, footer and button labels, no ids', () => {
  const text = interactivePreview({
    buttonsMessage: {
      contentText: 'Você aprova o orçamento?',
      footerText: 'Vobi',
      buttons: [
        { buttonId: 'id-yes', buttonText: { displayText: 'Sim' }, type: 1 },
        { buttonId: 'id-no', buttonText: { displayText: 'Não' }, type: 1 },
      ],
      headerType: 1,
    },
  })
  assert.equal(text, '[buttons] Você aprova o orçamento?\nVobi\n[options] Sim | Não')
  assert.ok(!text.includes('id-yes'))
})

test('listMessage: sections and rows with descriptions', () => {
  const text = interactivePreview({
    listMessage: {
      title: 'Escolha a etapa',
      description: 'Qual etapa deseja ver?',
      buttonText: 'Ver etapas',
      listType: 1,
      sections: [
        { title: 'Obra', rows: [{ title: 'Fundação', description: 'semana 1', rowId: 'r1' }, { title: 'Alvenaria', rowId: 'r2' }] },
      ],
    },
  })
  assert.equal(text, '[list] Escolha a etapa\nQual etapa deseja ver?\n(opened with "Ver etapas")\n[options] Obra: Fundação — semana 1 | Obra: Alvenaria')
})

test('templateMessage: hydrated buttons of every kind', () => {
  const text = interactivePreview({
    templateMessage: {
      hydratedTemplate: {
        hydratedTitleText: 'Pedido 42',
        hydratedContentText: 'Confirma a entrega?',
        hydratedButtons: [
          { index: 0, quickReplyButton: { displayText: 'Confirmar', id: 'q1' } },
          { index: 1, urlButton: { displayText: 'Rastrear', url: 'https://example.com/t' } },
          { index: 2, callButton: { displayText: 'Ligar', phoneNumber: '+5511999999999' } },
        ],
      },
    },
  })
  assert.equal(text, '[template] Pedido 42\nConfirma a entrega?\n[options] Confirmar | Rastrear — link https://example.com/t | Ligar — call +5511999999999')
})

test('interactiveMessage: native flow quick replies and single_select', () => {
  const text = interactivePreview({
    interactiveMessage: {
      header: { title: 'Atendimento', hasMediaAttachment: false },
      body: { text: 'Como podemos ajudar?' },
      footer: { text: 'Responda abaixo' },
      nativeFlowMessage: {
        buttons: [
          { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Falar com humano', id: 'h' }) },
          { name: 'single_select', buttonParamsJson: JSON.stringify({ title: 'Menu', sections: [{ title: 'Opções', rows: [{ title: 'Boleto', id: 'b' }] }] }) },
          { name: 'cta_url', buttonParamsJson: '{not json' },
        ],
      },
    },
  })
  assert.equal(text, '[interactive] Atendimento\nComo podemos ajudar?\nResponda abaixo\n[options] Falar com humano | Opções: Boleto')
})

test('interactiveMessage: carousel cards rendered, bounded', () => {
  const card = n => ({ body: { text: `Card ${n}` }, nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: `Pick ${n}` }) }] } })
  const text = interactivePreview({
    interactiveMessage: { body: { text: 'Escolha' }, carouselMessage: { cards: Array.from({ length: 20 }, (_, i) => card(i + 1)) } },
  })
  assert.ok(text.startsWith('[interactive] Escolha\n[card 1] Card 1\n[options] Pick 1'))
  assert.ok(text.includes('[card 10]'))
  assert.ok(!text.includes('[card 11]'))
})

test('replies: selected label, falling back to the id', () => {
  assert.equal(interactivePreview({ buttonsResponseMessage: { selectedButtonId: 'id-yes', selectedDisplayText: 'Sim' } }), '[button reply] Sim')
  assert.equal(interactivePreview({ buttonsResponseMessage: { selectedButtonId: 'id-yes' } }), '[button reply] id-yes')
  assert.equal(interactivePreview({ listResponseMessage: { title: 'Fundação', singleSelectReply: { selectedRowId: 'r1' } } }), '[list reply] Fundação')
  assert.equal(interactivePreview({ templateButtonReplyMessage: { selectedId: 'q1', selectedDisplayText: 'Confirmar' } }), '[button reply] Confirmar')
  assert.equal(interactivePreview({ interactiveResponseMessage: { body: { text: 'Falar com humano' }, nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{}' } } }), '[reply] Falar com humano')
})

test('options capped', () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ title: `Row ${i}` }))
  const text = interactivePreview({ listMessage: { title: 'Big', sections: [{ rows }] } })
  assert.ok(text.endsWith('| … 30 more'))
})

test('hostile or empty shapes never throw and give undefined', () => {
  for (const payload of [
    {},
    { conversation: 'hi' },
    { buttonsMessage: null },
    { buttonsMessage: 'x' },
    { buttonsMessage: { buttons: 'nope' } },
    { listMessage: { sections: [null, { rows: [1, null, {}] }] } },
    { interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'quick_reply', buttonParamsJson: 'x'.repeat(20000) }] } } },
    { templateMessage: { fourRowTemplate: { content: { namespace: 'n' } } } },
  ]) {
    assert.equal(interactivePreview(payload), undefined, JSON.stringify(payload).slice(0, 80))
  }
})

test('viewOnceInteractive looks through view-once only around interactive content', () => {
  const inner = { messageContextInfo: {}, interactiveMessage: { body: { text: 'Oi' } } }
  assert.equal(viewOnceInteractive({ viewOnceMessage: { message: inner } }), inner)
  assert.equal(viewOnceInteractive({ viewOnceMessageV2: { message: inner } }), inner)
  // A view-once photo stays wrapped.
  assert.equal(viewOnceInteractive({ viewOnceMessage: { message: { imageMessage: { caption: 'x' } } } }), undefined)
  assert.equal(viewOnceInteractive({ interactiveMessage: {} }), undefined)
})
