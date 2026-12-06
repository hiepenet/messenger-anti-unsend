import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  attachDomProbe,
  type DomProbeCallbacks,
  type ObservedDomEdit,
  type ObservedDomMessage,
  type ObservedDomUnsend
} from '../../src/messenger/dom-probe.js';

function createHarness(initialHtml = '') {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><main role="main">${initialHtml}</main></body></html>`, {
    url: 'https://www.messenger.com/t/123456'
  });
  const mainRoot = dom.window.document.querySelector('main') as unknown as HTMLElement;

  const newMessages: ObservedDomMessage[] = [];
  const edits: ObservedDomEdit[] = [];
  const unsends: ObservedDomUnsend[] = [];

  const callbacks: DomProbeCallbacks = {
    onNewMessage: vi.fn((msg) => newMessages.push(msg)),
    onMessageEdited: vi.fn((edit) => edits.push(edit)),
    onMessageUnsent: vi.fn((unsend) => unsends.push(unsend))
  };

  const probe = attachDomProbe(mainRoot, callbacks);

  const flushMutations = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  return { dom, document: dom.window.document, mainRoot, callbacks, newMessages, edits, unsends, probe, flushMutations };
}

describe('Messenger Semantic DOM Probe (attachDomProbe)', () => {
  it('extracts consecutive grouped bubbles, inherits sender metadata, converts inline emoji + <br>, and ignores timestamps/reactions', () => {
    const { document, probe, newMessages } = createHarness(`
      <div role="row" id="r1">
        <h4>Trần Bình</h4>
        <a href="https://www.facebook.com/tran.binh"><img src="https://scontent.xx.fbcdn.net/avatar.jpg" alt="Trần Bình" width="28" height="28" /></a>
        <div data-message-bubble="true">
          <div dir="auto">Chào mọi người</div>
        </div>
        <time>10:30</time>
        <button aria-label="Bày tỏ cảm xúc">👍 2</button>
      </div>
      <div role="row" id="r2">
        <div data-message-bubble="true">
          <div dir="auto">Haha <img src="https://static.xx.fbcdn.net/images/emoji.php/v9/laugh.png" alt="😂" /><br />dòng 2</div>
        </div>
        <span data-timestamp="true">10:31</span>
        <div role="button" aria-label="React to message">❤️</div>
      </div>
      <div role="row" id="r3">
        <h4>Lê Hoa</h4>
        <div data-message-bubble="true">
          <div dir="auto">Ok bạn ơi</div>
        </div>
      </div>
    `);

    probe.scanExisting();

    expect(newMessages).toHaveLength(3);

    const row1 = document.getElementById('r1')!;
    const row2 = document.getElementById('r2')!;
    expect(row1.getAttribute('data-au-id')).toBeTruthy();
    expect(row2.getAttribute('data-au-id')).toBeTruthy();
    expect(row1.getAttribute('data-au-id')).not.toBe(row2.getAttribute('data-au-id'));

    expect(newMessages[0]).toEqual({
      localMsgId: row1.getAttribute('data-au-id'),
      senderName: 'Trần Bình',
      senderKey: 'https://www.facebook.com/tran.binh',
      isSelf: false,
      textContent: 'Chào mọi người',
      specialIcon: null,
      media: []
    });

    expect(newMessages[1]).toEqual({
      localMsgId: row2.getAttribute('data-au-id'),
      senderName: 'Trần Bình',
      senderKey: 'https://www.facebook.com/tran.binh',
      isSelf: false,
      textContent: 'Haha 😂\ndòng 2',
      specialIcon: null,
      media: []
    });

    // Row 3 has a new sender header without a profile link -> must NOT inherit Trần Bình's senderKey
    expect(newMessages[2].senderName).toBe('Lê Hoa');
    expect(newMessages[2].senderKey).toBeNull();
    expect(newMessages[2].isSelf).toBe(false);

    // Re-scanning unchanged rows must be idempotent
    probe.scanExisting();
    expect(newMessages).toHaveLength(3);
    probe.disconnect();
  });

  it('detects self-sent messages from "Bạn đã gửi", "You sent", and [data-self="true"] indicators', () => {
    const { probe, newMessages } = createHarness(`
      <div role="row">
        <h4>Bạn đã gửi</h4>
        <div dir="auto">Tin nhắn tiếng Việt của tôi</div>
      </div>
      <div role="row">
        <span>You sent</span>
        <div dir="auto">My English outgoing message</div>
      </div>
      <div role="row" data-self="true">
        <div dir="auto">Explicit data-self outgoing</div>
      </div>
    `);

    probe.scanExisting();

    expect(newMessages).toHaveLength(3);
    expect(newMessages[0].isSelf).toBe(true);
    expect(newMessages[0].textContent).toBe('Tin nhắn tiếng Việt của tôi');
    expect(newMessages[1].isSelf).toBe(true);
    expect(newMessages[1].textContent).toBe('My English outgoing message');
    expect(newMessages[2].isSelf).toBe(true);
    expect(newMessages[2].textContent).toBe('Explicit data-self outgoing');

    probe.disconnect();
  });

  it('fires onMessageUnsent once on real system unsend mutation and distinguishes peer vs self unsend', async () => {
    const { document, probe, newMessages, unsends, flushMutations } = createHarness(`
      <div role="row" id="peer-row">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <div dir="auto">Tin nhắn sắp bị thu hồi</div>
        </div>
      </div>
      <div role="row" id="self-row">
        <h4>Bạn đã gửi</h4>
        <div data-message-bubble="true">
          <div dir="auto">Tin tự gửi sắp thu hồi</div>
        </div>
      </div>
      <div role="row" id="en-self-row">
        <span>You sent</span>
        <div data-message-bubble="true">
          <div dir="auto">English self message</div>
        </div>
      </div>
    `);

    probe.scanExisting();
    expect(newMessages).toHaveLength(3);

    const peerRow = document.getElementById('peer-row')!;
    const selfRow = document.getElementById('self-row')!;
    const enSelfRow = document.getElementById('en-self-row')!;

    const peerId = peerRow.getAttribute('data-au-id')!;
    const selfId = selfRow.getAttribute('data-au-id')!;
    const enSelfId = enSelfRow.getAttribute('data-au-id')!;

    // Mutate peer row: remove message bubble and render system tombstone
    peerRow.querySelector('[data-message-bubble]')!.remove();
    const peerTombstone = document.createElement('span');
    peerTombstone.textContent = 'Trần Bình đã thu hồi một tin nhắn';
    peerRow.appendChild(peerTombstone);

    // Mutate self row (Vietnamese): italicized system tombstone with dir="auto"
    selfRow.querySelector('[data-message-bubble]')!.remove();
    const selfTombstone = document.createElement('div');
    selfTombstone.setAttribute('dir', 'auto');
    selfTombstone.innerHTML = '<i>Bạn đã thu hồi một tin nhắn</i>';
    selfRow.appendChild(selfTombstone);

    // Mutate self row (English)
    enSelfRow.querySelector('[data-message-bubble]')!.remove();
    const enTombstone = document.createElement('div');
    enTombstone.textContent = 'You unsent a message';
    enSelfRow.appendChild(enTombstone);

    await flushMutations();

    expect(unsends).toEqual([
      { localMsgId: peerId, isSystemSelfUnsend: false },
      { localMsgId: selfId, isSystemSelfUnsend: true },
      { localMsgId: enSelfId, isSystemSelfUnsend: true }
    ]);

    // Further DOM noise on already-unsent row must NOT emit duplicate onMessageUnsent
    peerTombstone.setAttribute('class', 'updated-style');
    peerRow.appendChild(document.createElement('span'));
    await flushMutations();
    expect(unsends).toHaveLength(3);

    probe.disconnect();
  });

  it('fires onMessageEdited excluding "Đã chỉnh sửa" / "Edited" badge text and does NOT fire onMessageUnsent', async () => {
    const { document, probe, edits, unsends, flushMutations } = createHarness(`
      <div role="row" id="edit-vi">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <div dir="auto">Bản gốc 1</div>
        </div>
      </div>
      <div role="row" id="edit-en">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <div dir="auto">Original text</div>
        </div>
      </div>
    `);

    probe.scanExisting();

    const rowVi = document.getElementById('edit-vi')!;
    const rowEn = document.getElementById('edit-en')!;
    const idVi = rowVi.getAttribute('data-au-id')!;
    const idEn = rowEn.getAttribute('data-au-id')!;

    // Update text and add Vietnamese "Đã chỉnh sửa" badge sibling with dir="auto"
    rowVi.querySelector('[dir="auto"]')!.textContent = 'Bản đã sửa xong';
    const viBadge = document.createElement('span');
    viBadge.setAttribute('dir', 'auto');
    viBadge.textContent = 'Đã chỉnh sửa';
    rowVi.querySelector('[data-message-bubble]')!.appendChild(viBadge);

    // Update text with nested "Edited" badge span
    rowEn.querySelector('[dir="auto"]')!.innerHTML = 'Updated English text <span>Edited</span>';

    await flushMutations();

    expect(unsends).toHaveLength(0);
    expect(edits).toEqual([
      { localMsgId: idVi, newTextContent: 'Bản đã sửa xong' },
      { localMsgId: idEn, newTextContent: 'Updated English text' }
    ]);

    probe.disconnect();
  });

  it('Review Focus #1: treats spoofed user text "Trần Bình đã thu hồi một tin nhắn" (new or edited) as normal chat text and NEVER triggers onMessageUnsent', async () => {
    const { document, mainRoot, probe, newMessages, edits, unsends, flushMutations } = createHarness(`
      <div role="row" id="spoof-initial">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <div dir="auto">Trần Bình đã thu hồi một tin nhắn</div>
        </div>
      </div>
      <div role="row" id="spoof-edit">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <div dir="auto">Tin nhắn bình thường</div>
        </div>
      </div>
    `);

    probe.scanExisting();

    expect(unsends).toHaveLength(0);
    expect(newMessages).toHaveLength(2);
    expect(newMessages[0].textContent).toBe('Trần Bình đã thu hồi một tin nhắn');

    // User edits existing normal bubble to say "Trần Bình đã thu hồi một tin nhắn"
    const spoofEditRow = document.getElementById('spoof-edit')!;
    const spoofEditId = spoofEditRow.getAttribute('data-au-id')!;
    spoofEditRow.querySelector('[dir="auto"]')!.textContent = 'Trần Bình đã thu hồi một tin nhắn';
    const badge = document.createElement('span');
    badge.textContent = 'Đã chỉnh sửa';
    spoofEditRow.appendChild(badge);

    // Another user dynamically sends a brand new bubble saying "Bạn đã thu hồi một tin nhắn"
    const liveSpoofRow = document.createElement('div');
    liveSpoofRow.setAttribute('role', 'row');
    liveSpoofRow.innerHTML = `
      <h4>Lê Hoa</h4>
      <div data-message-bubble="true">
        <div dir="auto">Bạn đã thu hồi một tin nhắn</div>
      </div>
    `;
    mainRoot.appendChild(liveSpoofRow);

    await flushMutations();

    expect(unsends).toHaveLength(0);
    expect(edits).toEqual([
      { localMsgId: spoofEditId, newTextContent: 'Trần Bình đã thu hồi một tin nhắn' }
    ]);
    expect(newMessages).toHaveLength(3);
    expect(newMessages[2].textContent).toBe('Bạn đã thu hồi một tin nhắn');

    probe.disconnect();
  });

  it('extracts image, sticker, video, audio (tag & voice clip), and file attachment media candidates', () => {
    const { probe, newMessages } = createHarness(`
      <div role="row">
        <h4>Trần Bình</h4>
        <div data-message-bubble="true">
          <img src="https://scontent.xx.fbcdn.net/photo1.jpg" alt="Ảnh biển" />
        </div>
      </div>
      <div role="row">
        <div aria-label="Nhãn dán Mèo vui vẻ">
          <img src="https://scontent.xx.fbcdn.net/sticker_cat.png" alt="😂" />
        </div>
      </div>
      <div role="row">
        <video src="blob:https://www.messenger.com/vid-001" aria-label="Video quay màn hình"></video>
      </div>
      <div role="row">
        <audio src="blob:https://www.messenger.com/aud-001"></audio>
      </div>
      <div role="row">
        <div role="region" aria-label="Tin nhắn thoại 0:08" data-src="blob:https://www.messenger.com/voice-002">
          <button aria-label="Phát tin nhắn thoại">Play</button>
        </div>
      </div>
      <div role="row">
        <a href="https://cdn.fbsbx.com/v/bao-cao-q4.pdf" download="bao-cao-q4.pdf">
          <span>bao-cao-q4.pdf</span>
          <span>2.4 MB</span>
        </a>
      </div>
      <div role="row">
        <div role="button" class="file-attachment-card">
          <span dir="auto">du-lieu-lon.zip</span>
          <span dir="auto">30.2 MB</span>
        </div>
      </div>
    `);

    probe.scanExisting();

    expect(newMessages).toHaveLength(7);

    expect(newMessages[0].media).toEqual([
      {
        mediaType: 'image',
        src: 'https://scontent.xx.fbcdn.net/photo1.jpg',
        altOrName: 'Ảnh biển',
        displayedSizeText: null
      }
    ]);

    expect(newMessages[1].media).toEqual([
      {
        mediaType: 'sticker',
        src: 'https://scontent.xx.fbcdn.net/sticker_cat.png',
        altOrName: 'Nhãn dán Mèo vui vẻ',
        displayedSizeText: null
      }
    ]);

    expect(newMessages[2].media).toEqual([
      {
        mediaType: 'video',
        src: 'blob:https://www.messenger.com/vid-001',
        altOrName: 'Video quay màn hình',
        displayedSizeText: null
      }
    ]);

    expect(newMessages[3].media).toEqual([
      {
        mediaType: 'audio',
        src: 'blob:https://www.messenger.com/aud-001',
        altOrName: 'audio',
        displayedSizeText: null
      }
    ]);

    expect(newMessages[4].media).toEqual([
      {
        mediaType: 'audio',
        src: 'blob:https://www.messenger.com/voice-002',
        altOrName: 'Tin nhắn thoại 0:08',
        displayedSizeText: null
      }
    ]);

    expect(newMessages[5].media).toEqual([
      {
        mediaType: 'file',
        src: 'https://cdn.fbsbx.com/v/bao-cao-q4.pdf',
        altOrName: 'bao-cao-q4.pdf',
        displayedSizeText: '2.4 MB'
      }
    ]);

    expect(newMessages[6].media).toEqual([
      {
        mediaType: 'file',
        src: null,
        altOrName: 'du-lieu-lon.zip',
        displayedSizeText: '30.2 MB'
      }
    ]);
    // File card spans with dir="auto" must not leak into message textContent
    expect(newMessages[6].textContent).toBe('');

    probe.disconnect();
  });

  it('is 100% browser-serializable via attachDomProbe.toString() and stops observing after disconnect()', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><main><div role="row"><h4>An</h4><div dir="auto">Hi</div></div></main></body></html>`);
    const mainEl = dom.window.document.querySelector('main') as unknown as HTMLElement;

    // Evaluate serialized attachDomProbe in an isolated function scope (simulating Playwright page.evaluate)
    const isolatedAttach = new Function(`return (${attachDomProbe.toString()});`)() as typeof attachDomProbe;
    const observed: ObservedDomMessage[] = [];

    const handle = isolatedAttach(mainEl, {
      onNewMessage: (m) => observed.push(m),
      onMessageEdited: () => {},
      onMessageUnsent: () => {}
    });

    handle.scanExisting();
    expect(observed).toHaveLength(1);
    expect(observed[0].textContent).toBe('Hi');

    handle.disconnect();

    const row2 = dom.window.document.createElement('div');
    row2.setAttribute('role', 'row');
    row2.innerHTML = '<h4>An</h4><div dir="auto">After disconnect</div>';
    mainEl.appendChild(row2);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(observed).toHaveLength(1);
  });

  it('detects Comet-style plain [dir="auto"] unsend tombstone and ignores *italic* in-place user edit spoofs without data-message-bubble', async () => {
    const { dom, probe, newMessages, edits, unsends, flushMutations } = createHarness(`
      <div role="row" id="comet-real-row">
        <h4>Lê Minh</h4>
        <div role="gridcell">
          <div dir="auto" id="orig-bubble-1">Tin nhắn bí mật trên Comet</div>
          <div role="button" aria-label="Trả lời"></div>
        </div>
      </div>
      <div role="row" id="comet-italic-spoof">
        <h4>Trần Bình</h4>
        <div role="gridcell">
          <div dir="auto" id="orig-bubble-2">Xin chào mọi người</div>
        </div>
      </div>
    `);

    probe.scanExisting();
    expect(newMessages).toHaveLength(2);
    const realId = newMessages[0].localMsgId;
    const spoofId = newMessages[1].localMsgId;

    // 1. Real Comet unsend: original bubble + action button removed, replaced by plain [dir="auto"] tombstone without <i> or data-unsent
    const realRow = dom.window.document.getElementById('comet-real-row')!;
    realRow.querySelector('[role="gridcell"]')!.innerHTML =
      '<div dir="auto" class="x193iq5w">Lê Minh đã thu hồi một tin nhắn</div>';

    // 2. Spoofed italic edit: existing user bubble edited in-place with <em> markup (no data-message-bubble)
    const spoofBubble = dom.window.document.getElementById('orig-bubble-2')!;
    spoofBubble.innerHTML = '<em>Trần Bình đã thu hồi một tin nhắn</em>';

    await flushMutations();

    expect(unsends).toEqual([{ localMsgId: realId, isSystemSelfUnsend: false }]);
    expect(edits).toEqual([
      { localMsgId: spoofId, newTextContent: 'Trần Bình đã thu hồi một tin nhắn' }
    ]);
    probe.disconnect();
  });

  it('ignores external/link-shim URLs with size strings and preserves plain text messages like "500 MB"', () => {
    const { probe, newMessages } = createHarness(`
      <div role="row">
        <h4>Hoàng</h4>
        <div role="gridcell">
          <div dir="auto">500 MB</div>
          <span>10:30</span>
        </div>
      </div>
      <div role="row">
        <h4>Hoàng</h4>
        <div role="gridcell">
          <a href="https://l.messenger.com/l.php?u=https%3A%2F%2Fevil.example%2Fpayload.zip">
            <span>payload.zip</span>
            <span>2.4 MB</span>
          </a>
        </div>
      </div>
    `);

    probe.scanExisting();
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].textContent).toBe('500 MB');
    expect(newMessages[0].media).toEqual([]);
    probe.disconnect();
  });

  it('parses real 2026 Messenger [data-scope="messages_table"][data-message-id] DOM, skips historical "Tin nhắn đã xóa", and fires unsend even when React replaces the node', async () => {
    const { document, probe, newMessages, unsends, flushMutations } = createHarness(`
      <div role="log" aria-label="Tin nhắn trong cuộc trò chuyện với Hiệp và Dy">
        <div data-scope="messages_table" tabindex="0">
          <h3 dir="auto">Hiệp, Dy</h3>
          <span dir="auto">Ph X Dy đã tạo nhóm này</span>
        </div>
        <div data-scope="messages_table" tabindex="0">
          <span dir="auto">Dy đã tạo nhóm chat.</span>
        </div>
        <div aria-label="Lúc 14:05, Bạn: Shdjd" aria-roledescription="tin nhắn" data-message-id="mid.$self1" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Bạn đã gửi</span></h4>
          <span dir="auto"><div dir="auto">Shdjd</div></span>
        </div>
        <div aria-label="Nhập, Tin nhắn do Bạn gửi lúc 14:05: Shdjd" role="button" tabindex="-1">
          <span dir="auto">Nhập, Tin nhắn do Bạn gửi lúc 14:05: Shdjd</span>
        </div>
        <div aria-label="Lúc 14:05, Hiệp: Tin nhắn đã xóa" aria-roledescription="tin nhắn" data-message-id="mid.$olddeleted" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>
        </div>
        <div id="dy-live-msg" aria-label="Lúc 14:06, Dy: Alo 123" aria-roledescription="tin nhắn" data-message-id="mid.$dy999" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Dy</span></h4>
          <span dir="auto"><div dir="auto">Alo 123</div></span>
        </div>
      </div>
    `);

    probe.scanExisting();

    // Skips header, system event, screen-reader button, and historical "Tin nhắn đã xóa"; captures self + Dy messages
    expect(newMessages).toHaveLength(2);
    expect(newMessages[0]).toMatchObject({
      localMsgId: 'mid.$self1',
      isSelf: true,
      textContent: 'Shdjd'
    });
    expect(newMessages[1]).toMatchObject({
      localMsgId: 'mid.$dy999',
      senderName: 'Dy',
      isSelf: false,
      textContent: 'Alo 123'
    });

    // Simulate React replacing the entire [data-scope="messages_table"] DOM node on unsend with "đã xóa một tin nhắn"
    const oldNode = document.getElementById('dy-live-msg')!;
    const replacementNode = document.createElement('div');
    replacementNode.setAttribute('aria-label', 'Lúc 14:06, Dy: Tin nhắn đã xóa');
    replacementNode.setAttribute('aria-roledescription', 'tin nhắn');
    replacementNode.setAttribute('data-message-id', 'mid.$dy999');
    replacementNode.setAttribute('data-scope', 'messages_table');
    replacementNode.innerHTML =
      '<h4 dir="auto"><span>Dy</span></h4><span dir="auto"><div dir="auto">Dy đã xóa một tin nhắn</div></span>';
    oldNode.replaceWith(replacementNode);

    await flushMutations();

    expect(unsends).toEqual([{ localMsgId: 'mid.$dy999', isSystemSelfUnsend: false }]);
    probe.disconnect();
  });

  it('excludes CSS-sized 28x28 sender avatars and 14x14 seen-by avatars from media and still fires unsend when avatar stays in tombstone row', async () => {
    const { document, probe, newMessages, unsends, flushMutations } = createHarness(`
      <div role="log">
        <div id="msg-with-avatar" aria-label="Lúc 14:15, Hiệp: Jdjsjf" aria-roledescription="tin nhắn" data-message-id="mid.$avatar1" data-scope="messages_table" tabindex="0">
          <img id="sender-av" src="https://scontent.xx.fbcdn.net/453178253_n.png" alt="Nguyễn Hoàng Hiệp" />
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Jdjsjf</div></span>
          <img id="seen-av" src="https://scontent.xx.fbcdn.net/seen.jpg" alt="Đã xem bởi Ph X Dy" />
        </div>
      </div>
    `);

    const senderAv = document.getElementById('sender-av')!;
    senderAv.getBoundingClientRect = () => ({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28, x: 0, y: 0, toJSON: () => ({}) });

    probe.scanExisting();
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].textContent).toBe('Jdjsjf');
    expect(newMessages[0].media).toEqual([]);

    // Unsend happens: text becomes "Hiệp đã xóa một tin nhắn" & aria-label updates, while sender avatar <img> remains in the row!
    const row = document.getElementById('msg-with-avatar')!;
    row.setAttribute('aria-label', 'Lúc 14:15, Hiệp: Tin nhắn đã xóa');
    row.innerHTML = `
      <img id="sender-av2" src="https://scontent.xx.fbcdn.net/453178253_n.png" alt="Nguyễn Hoàng Hiệp" />
      <h4 dir="auto"><span>Hiệp</span></h4>
      <span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>
    `;

    await flushMutations();
    expect(unsends).toEqual([{ localMsgId: 'mid.$avatar1', isSystemSelfUnsend: false }]);
    probe.disconnect();
  });

  it('captures Messenger Like icon (<svg>) as specialIcon="like" (zero image/sticker media) without picking up 28x28 sender avatar or 16x16 action icons, and detects unsend', async () => {
    const { document, probe, newMessages, unsends, flushMutations } = createHarness(`
      <div role="log">
        <div id="like-row" aria-label="Lúc 15:33, Hiệp: Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up" aria-roledescription="tin nhắn" data-message-id="mid.$like1" data-scope="messages_table" tabindex="0">
          <div role="button"><img id="like-sender-av" src="https://scontent.xx.fbcdn.net/453178253_n.png" alt="Nguyễn Hoàng Hiệp" /></div>
          <h4 dir="auto"><span>Hiệp</span></h4>
          <div role="img" aria-label="Like, thumbs up">
            <svg viewBox="0 0 16 16" width="36" height="36"><path d="M16,9.1z" fill="var(--chat-composer-button-color)"></path></svg>
          </div>
          <div role="button" aria-label="Bày tỏ cảm xúc"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1 1"/></svg></div>
          <svg id="stray-hover-svg" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M2 2"/></svg>
        </div>
      </div>
    `);

    const senderAv = document.getElementById('like-sender-av')!;
    senderAv.getBoundingClientRect = () => ({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28, x: 0, y: 0, toJSON: () => ({}) });

    probe.scanExisting();
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].specialIcon).toBe('like');
    expect(newMessages[0].media).toEqual([]);

    // Unsend Like icon: SVG disappears, row aria-label becomes "Tin nhắn đã xóa", 28x28 avatar stays
    const row = document.getElementById('like-row')!;
    row.setAttribute('aria-label', 'Lúc 15:33, Hiệp: Tin nhắn đã xóa');
    row.innerHTML = `
      <div role="button"><img id="like-sender-av2" src="https://scontent.xx.fbcdn.net/453178253_n.png" alt="Nguyễn Hoàng Hiệp" /></div>
      <h4 dir="auto"><span>Hiệp</span></h4>
      <span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>
    `;
    const senderAv2 = document.getElementById('like-sender-av2')!;
    senderAv2.getBoundingClientRect = () => ({ width: 28, height: 28, top: 0, left: 0, right: 28, bottom: 28, x: 0, y: 0, toJSON: () => ({}) });

    await flushMutations();
    expect(unsends).toEqual([{ localMsgId: 'mid.$like1', isSystemSelfUnsend: false }]);
    probe.disconnect();
  });

  it('extracts standalone emoji <img> outside [dir="auto"] as native emoji text instead of an image attachment', async () => {
    const { document, probe, newMessages, unsends, flushMutations } = createHarness(`
      <div role="log">
        <div id="emoji-only-row" aria-label="Lúc 15:34, Hiệp: ❤️" aria-roledescription="tin nhắn" data-message-id="mid.$emo1" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Hiệp</span></h4>
          <img src="https://static.xx.fbcdn.net/images/emoji.php/v9/t6c/1/32/2764.png" alt="❤️" width="36" height="36" />
        </div>
      </div>
    `);

    probe.scanExisting();
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].textContent).toBe('❤️');
    expect(newMessages[0].media).toEqual([]);
    expect(newMessages[0].specialIcon).toBeNull();

    const row = document.getElementById('emoji-only-row')!;
    row.setAttribute('aria-label', 'Lúc 15:34, Hiệp: Tin nhắn đã xóa');
    row.innerHTML = `<h4 dir="auto"><span>Hiệp</span></h4><span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>`;
    await flushMutations();
    expect(unsends).toEqual([{ localMsgId: 'mid.$emo1', isSystemSelfUnsend: false }]);
    probe.disconnect();
  });

  it('coalesces burst mutations via throttle and prunes detached historical rows to bound memory', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body><main role="main"><div role="log" id="log"></div><div role="textbox" contenteditable="true" id="composer"></div></main></body></html>`,
      { url: 'https://www.messenger.com/t/123456' }
    );
    const mainRoot = dom.window.document.querySelector('main') as unknown as HTMLElement;
    const newMessages: ObservedDomMessage[] = [];
    const probe = attachDomProbe(
      mainRoot,
      {
        onNewMessage: (m) => newMessages.push(m),
        onMessageEdited: () => {},
        onMessageUnsent: () => {}
      },
      { throttleMs: 40, maxTrackedRows: 3 }
    );

    const log = dom.window.document.getElementById('log')!;
    for (let i = 1; i <= 5; i++) {
      const r = dom.window.document.createElement('div');
      r.setAttribute('data-scope', 'messages_table');
      r.setAttribute('data-message-id', `mid.$m${i}`);
      r.setAttribute('aria-label', `Lúc 16:00, An: Tin ${i}`);
      r.innerHTML = `<h4>An</h4><div dir="auto">Tin ${i}</div>`;
      log.appendChild(r);
    }

    // Wait past the 40ms trailing throttle window
    await new Promise((r) => setTimeout(r, 70));
    expect(newMessages).toHaveLength(5);

    // Detach first 2 rows (simulating Messenger virtualized list) and add a 6th row -> trackedRows pruned to <= 3
    log.children[0].remove();
    log.children[0].remove();
    const r6 = dom.window.document.createElement('div');
    r6.setAttribute('data-scope', 'messages_table');
    r6.setAttribute('data-message-id', 'mid.$m6');
    r6.setAttribute('aria-label', 'Lúc 16:01, An: Tin 6');
    r6.innerHTML = `<h4>An</h4><div dir="auto">Tin 6</div>`;
    log.appendChild(r6);

    await new Promise((r) => setTimeout(r, 70));
    expect(newMessages).toHaveLength(6);
    expect(probe.getTrackedCount()).toBeLessThanOrEqual(3);
    probe.disconnect();
  });

  it('extracts numeric Facebook UID senderKey from Messenger Comet React Fiber I64 senderId tuple when row has no <a> profile link', () => {
    const { document, probe, newMessages } = createHarness(`
      <div role="log">
        <div id="fiber-peer" aria-label="Lúc 15:35, Hiệp: Xin chào" aria-roledescription="tin nhắn" data-message-id="mid.$fib1" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Xin chào</div></span>
        </div>
        <div id="fiber-self" aria-label="Lúc 15:36, Bạn: Ok" aria-roledescription="tin nhắn" data-message-id="mid.$fib2" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Bạn đã gửi</span></h4>
          <span dir="auto"><div dir="auto">Ok</div></span>
        </div>
      </div>
    `);

    const peerRow = document.getElementById('fiber-peer') as unknown as Record<string, unknown>;
    peerRow['__reactFiber$test1'] = {
      memoizedProps: {},
      return: {
        memoizedProps: {
          message: {
            messageId: 'mid.$fib1',
            senderId: [23290, 863684873] // 100030652008713
          }
        },
        return: null
      }
    };

    const selfRow = document.getElementById('fiber-self') as unknown as Record<string, unknown>;
    selfRow['__reactFiber$test2'] = {
      memoizedProps: {
        message: {
          messageId: 'mid.$fib2',
          senderId: [23304, -1887795043] // signed int32 lo for 2407172253 -> 100092325038237
        }
      },
      return: null
    };

    probe.scanExisting();
    expect(newMessages).toHaveLength(2);
    expect(newMessages[0].senderKey).toBe('100030652008713');
    expect(newMessages[0].isSelf).toBe(false);
    expect(newMessages[1].senderKey).toBe('100092325038237');
    expect(newMessages[1].isSelf).toBe(true);
    probe.disconnect();
  });

  it('prefers full Facebook display name from 28x28 sender avatar over short <h4>/aria-label and propagates it to avatar-less bubbles via senderKey (including from tombstones)', () => {
    const { document, probe, newMessages } = createHarness(`
      <div role="log">
        <div id="hist-tomb" aria-label="Lúc 16:40, Hiệp: Tin nhắn đã xóa" aria-roledescription="tin nhắn" data-message-id="mid.$old_tomb" data-scope="messages_table" tabindex="0">
          <div role="button"><img id="av-tomb" src="https://scontent.xx.fbcdn.net/av1.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>
        </div>
        <div id="no-av-first" aria-label="Lúc 16:41, Hiệp: Tin không có avatar" aria-roledescription="tin nhắn" data-message-id="mid.$noav1" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Tin không có avatar</div></span>
          <img src="https://scontent.xx.fbcdn.net/seen.jpg" alt="Đã xem bởi Ph X Dy" width="14" height="14" />
        </div>
        <div id="with-av-second" aria-label="Lúc 16:42, Hiệp: Có avatar và ảnh" aria-roledescription="tin nhắn" data-message-id="mid.$withav2" data-scope="messages_table" tabindex="0">
          <div role="button"><img id="av-live" src="https://scontent.xx.fbcdn.net/av1.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
          <h4 dir="auto"><span>Hiệp</span></h4>
          <span dir="auto"><div dir="auto">Có avatar và ảnh</div></span>
          <a href="/messenger_media/?attachment_id=999" aria-label="Mở ảnh"><img src="https://scontent.xx.fbcdn.net/photo.jpg" alt="Mở ảnh" width="200" height="200" /></a>
        </div>
        <div id="dy-top-no-av" aria-label="Lúc 16:43, Dy: Bubble trên cùng chưa có avatar" aria-roledescription="tin nhắn" data-message-id="mid.$dy_top" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Dy</span></h4>
          <span dir="auto"><div dir="auto">Bubble trên cùng chưa có avatar</div></span>
        </div>
        <div id="dy-bottom-av" aria-label="Lúc 16:43, Dy: Bubble cuối cụm có avatar" aria-roledescription="tin nhắn" data-message-id="mid.$dy_bot" data-scope="messages_table" tabindex="0">
          <div role="button"><img id="av-dy" src="https://scontent.xx.fbcdn.net/av_dy.png" alt="Phạm Xuân Duy" width="28" height="28" /></div>
          <span dir="auto"><div dir="auto">Bubble cuối cụm có avatar</div></span>
        </div>
      </div>
    `);

    const attachFiber = (id: string, senderId: [number, number]) => {
      const el = document.getElementById(id) as unknown as Record<string, unknown>;
      el['__reactFiber$full'] = {
        memoizedProps: { message: { messageId: id, senderId } },
        return: null
      };
    };

    attachFiber('hist-tomb', [23290, 863684873]); // 100030652008713
    attachFiber('no-av-first', [23290, 863684873]);
    attachFiber('with-av-second', [23290, 863684873]);
    attachFiber('dy-top-no-av', [23300, 123456789]);
    attachFiber('dy-bottom-av', [23300, 123456789]);

    probe.scanExisting();

    expect(newMessages).toHaveLength(4);
    expect(newMessages[0].senderName).toBe('Nguyễn Hoàng Hiệp');
    expect(newMessages[1].senderName).toBe('Nguyễn Hoàng Hiệp');
    expect(newMessages[1].media).toHaveLength(1);
    expect(newMessages[1].media[0].mediaType).toBe('image');
    expect(newMessages[2].senderName).toBe('Phạm Xuân Duy');
    expect(newMessages[3].senderName).toBe('Phạm Xuân Duy');
    probe.disconnect();
  });

  it('detects deferred video placeholder ([aria-label*="Phát video"]) as video without misclassifying its poster <img> as a static photo', () => {
    const { probe, newMessages } = createHarness(`
      <div role="log">
        <div aria-label="Lúc 16:50, Hiệp: Video" aria-roledescription="tin nhắn" data-message-id="mid.$defvid1" data-scope="messages_table" tabindex="0">
          <div role="button"><img src="https://scontent.xx.fbcdn.net/av1.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
          <h4 dir="auto"><span>Hiệp</span></h4>
          <div role="button" aria-label="Phát video">
            <img src="https://scontent.xx.fbcdn.net/video_poster.jpg" alt="Hình thu nhỏ video" width="240" height="320" />
          </div>
        </div>
      </div>
    `);

    probe.scanExisting();

    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].senderName).toBe('Nguyễn Hoàng Hiệp');
    expect(newMessages[0].media).toEqual([
      {
        mediaType: 'video',
        src: null,
        altOrName: 'Phát video',
        displayedSizeText: null
      }
    ]);
    probe.disconnect();
  });

  it('emits onMessageMediaAdded when an E2EE photo/video/sticker mounts lazily into an already-tracked text row and classifies sticker images from row aria-label', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body><main role="main">
        <div role="log">
          <div id="late-media-row" aria-label="Lúc 17:00, Hiệp: Xem video này" aria-roledescription="tin nhắn" data-message-id="mid.$late1" data-scope="messages_table" tabindex="0">
            <div role="button"><img src="https://scontent.xx.fbcdn.net/av1.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
            <h4 dir="auto"><span>Hiệp</span></h4>
            <span dir="auto"><div dir="auto">Xem video này</div></span>
          </div>
          <div id="row-aria-sticker" aria-label="Lúc 17:01, Hiệp: Có một nhãn dán đính kèm, tiêu đề là Mèo nhảy" aria-roledescription="tin nhắn" data-message-id="mid.$stk_aria" data-scope="messages_table" tabindex="0">
            <div role="button"><img src="https://scontent.xx.fbcdn.net/av1.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
            <h4 dir="auto"><span>Hiệp</span></h4>
            <img src="https://scontent.xx.fbcdn.net/v/t39.1997-6/12345.webp" alt="Mèo nhảy" width="120" height="120" />
          </div>
        </div>
      </main></body></html>`,
      { url: 'https://www.messenger.com/t/123456' }
    );
    const mainRoot = dom.window.document.querySelector('main') as unknown as HTMLElement;
    const newMessages: ObservedDomMessage[] = [];
    const mediaUpdates: Array<{ localMsgId: string; media: ObservedDomMessage['media'] }> = [];

    const probe = attachDomProbe(mainRoot, {
      onNewMessage: (m) => newMessages.push(m),
      onMessageEdited: () => {},
      onMessageUnsent: () => {},
      onMessageMediaAdded: (u) => mediaUpdates.push({ localMsgId: u.localMsgId, media: u.media })
    });

    probe.scanExisting();
    expect(newMessages).toHaveLength(2);
    expect(newMessages[0].media).toEqual([]);
    expect(newMessages[1].media).toEqual([
      {
        mediaType: 'sticker',
        src: 'https://scontent.xx.fbcdn.net/v/t39.1997-6/12345.webp',
        altOrName: 'Mèo nhảy',
        displayedSizeText: null
      }
    ]);

    // Simulate E2EE video decrypting and mounting lazily 1 tick after the text caption
    const lateRow = dom.window.document.getElementById('late-media-row')!;
    const vid = dom.window.document.createElement('video');
    vid.setAttribute('src', 'blob:https://www.messenger.com/late-video-1');
    lateRow.appendChild(vid);

    await new Promise((r) => setTimeout(r, 10));

    expect(mediaUpdates).toHaveLength(1);
    expect(mediaUpdates[0]).toEqual({
      localMsgId: 'mid.$late1',
      media: [
        {
          mediaType: 'video',
          src: 'blob:https://www.messenger.com/late-video-1',
          altOrName: 'video',
          displayedSizeText: null
        }
      ]
    });
    probe.disconnect();
  });

  it('extracts native 64-bit stickerId and stickerUri from child React Fiber (MWMessageRowBody) even on avatar-less consecutive sticker rows', () => {
    const stickerUrl = 'https://scontent.xx.fbcdn.net/v/t39.1997-6/45424819_n.webp';
    const { document, probe, newMessages } = createHarness(`
      <div role="log">
        <div id="native-stk-row" aria-label="Lúc 17:15, Hiệp: Có một nhãn dán đính kèm, tiêu đề là Bugcat Capoo" aria-roledescription="tin nhắn" data-message-id="mid.$stk_native1" data-scope="messages_table" tabindex="0">
          <h4 dir="auto"><span>Hiệp</span></h4>
          <div role="img" aria-label="Bugcat Capoo sticker" style="background-image: url(&quot;${stickerUrl}&quot;); width: 96px; height: 96px;"></div>
        </div>
      </div>
    `);

    const row = document.getElementById('native-stk-row') as unknown as Record<string, unknown>;
    // Simulate real Messenger Comet where MWMessageRowBody (with props.message.stickerId & senderId) is nested 3 levels DOWN inside row's fiber!
    row['__reactFiber$stk'] = {
      memoizedProps: { 'data-message-id': 'mid.$stk_native1' },
      return: null,
      child: {
        memoizedProps: {},
        child: {
          memoizedProps: {},
          child: {
            memoizedProps: {
              message: {
                messageId: 'mid.$stk_native1',
                senderId: [23290, 863684873], // 100030652008713
                stickerId: [55254, 4107447986] // 237318230421170
              }
            },
            child: null,
            sibling: null
          },
          sibling: null
        },
        sibling: null
      }
    };

    probe.scanExisting();

    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].senderKey).toBe('100030652008713');
    expect(newMessages[0].stickerId).toBe('237318230421170');
    expect(newMessages[0].stickerUri).toBe(stickerUrl);
    expect(newMessages[0].specialIcon).toBeNull();
    expect(newMessages[0].media).toHaveLength(1);
    expect(newMessages[0].media[0].mediaType).toBe('sticker');
    probe.disconnect();
  });

  it('caches React Fiber senderKey per row element so repeated scans do not re-walk Fiber on already-resolved rows', () => {
    const { document, probe, newMessages } = createHarness(`
      <div role="log" id="chat-log">
        <div id="cached-fiber-row" role="row" data-message-id="mid.$cf1">
          <div role="button"><img src="https://scontent.xx.fbcdn.net/av.jpg" alt="Nguyễn Văn A" width="28" height="28" /></div>
          <h4 dir="auto"><span>A</span></h4>
          <div dir="auto" data-message-bubble="true">Tin nhắn 1</div>
        </div>
      </div>
    `);

    const row = document.getElementById('cached-fiber-row')!;
    let fiberReads = 0;
    Object.defineProperty(row, '__reactFiber$perf', {
      enumerable: true,
      configurable: true,
      get() {
        fiberReads += 1;
        return {
          memoizedProps: {
            message: {
              messageId: 'mid.$cf1',
              senderId: [23290, 863684873]
            }
          },
          return: null
        };
      }
    });

    probe.scanExisting();
    expect(newMessages).toHaveLength(1);
    expect(newMessages[0].senderKey).toBe('100030652008713');
    expect(newMessages[0].senderName).toBe('Nguyễn Văn A');
    const readsAfterInitial = fiberReads;

    // Trigger 3 additional full scans (simulating rapid mutations in a busy group)
    probe.scanExisting();
    probe.scanExisting();
    probe.scanExisting();

    // Fiber must NOT be re-walked for an already-cached row element
    expect(fiberReads).toBe(readsAfterInitial);
    probe.disconnect();
  });
});
