'use client';
// src/components/CreateTableModal.jsx
// Open a new cash table on the escrow. Pass `room` (a TableRegistry room from
// useTableRegistry().publicRooms) to open the table *inside* that room: the
// table is created with the room's id, so PokerEscrow.buyIn enforces the room's
// access rule (lease live + NFT gate) for every seat, and the room's game type,
// seat count and buy-in bounds pre-fill and constrain the form.
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAccount } from 'wagmi';
import { useCreateTable, useNftGate } from '../hooks/usePokerWallet';
import { describeGate, roomBuyInError, isGated } from '../lib/roomGate';

const BLINDS_PRESETS = [10, 20, 50, 100, 200];
const GAME_OPTIONS   = [{ v:0, label:"No Limit Hold'em" }, { v:1, label:'Pot Limit Omaha' }];

export default function CreateTableModal({ onClose, room = null }) {
  const router = useRouter();
  const { address } = useAccount();
  const { createTable, status, newTableId, errorMsg } = useCreateTable();

  // A room fixes the game and seat count its lessee chose; the lobby's modal
  // only offers Hold'em/Omaha, so a room set to another variant falls back to
  // Hold'em here (the escrow records whatever is sent).
  const roomGame  = room && [0, 1].includes(Number(room.gameType)) ? Number(room.gameType) : null;
  const roomSeats = room && room.maxPlayers >= 2 && room.maxPlayers <= 9 ? Number(room.maxPlayers) : null;
  const roomMin   = room ? Number(room.minBuyIn || 0) : 0;
  const roomMax   = room ? Number(room.maxBuyIn || 0) : 0;

  const [gameType,   setGameType]   = useState(roomGame ?? 0);
  const [bigBlind,   setBigBlind]   = useState(20);
  const [customBB,   setCustomBB]   = useState('');
  const [buyIn,      setBuyIn]      = useState(Math.max(2000, roomMin));
  const [maxPlayers, setMaxPlayers] = useState(roomSeats ?? 6);

  const effectiveBB = customBB ? Number(customBB) : bigBlind;

  // Can the connected wallet actually sit in this room? The escrow would let
  // anyone *create* the table, but a non-holder could never buy in to it.
  const gate = useNftGate(room && isGated(room.nftGate) ? room.nftGate : null, address);
  const access = room ? describeGate({ gate: room.nftGate, name: gate.name, symbol: gate.symbol,
    balance: gate.balance, connected: !!address, loading: gate.loading }) : null;
  const roomExpired = room ? room.leaseExpiry * 1000 <= Date.now() : false;
  const buyInError  = room ? roomBuyInError({ buyIn, bigBlind: effectiveBB, minBuyIn: roomMin, maxBuyIn: roomMax }) : null;

  useEffect(() => {
    if (!customBB) setBuyIn(Math.max(effectiveBB * 100, roomMin));
  }, [effectiveBB]);
  useEffect(() => {
    if (newTableId) {
      const q = `?buyIn=${buyIn}&bigBlind=${effectiveBB}&maxPlayers=${maxPlayers}&gameType=${gameType}`;
      router.push(`/table/${newTableId}${q}`);
    }
  }, [newTableId]);

  const blocked = !!room && (roomExpired || access?.canSit === false || !!buyInError);
  const handleSubmit = () => {
    if (!effectiveBB || !buyIn || buyIn < effectiveBB * 2 || blocked) return;
    createTable({ buyIn, bigBlind: effectiveBB, maxPlayers, gameType, roomId: room?.id || 0 });
  };

  const busy = status === 'pending';
  const seatOptions = roomSeats
    ? [...new Set([2, 4, 6, 9, roomSeats])].filter(n => n <= roomSeats).sort((a, b) => a - b)
    : [2, 4, 6, 9];
  const segActive = '#18181c';

  return (
    <div style={{
      position:'fixed', inset:0,
      background:'rgba(0,0,0,.82)', backdropFilter:'blur(6px)',
      display:'flex', alignItems:'center', justifyContent:'center',
      zIndex:300, padding:16,
    }} onClick={onClose}>
      <div className="glass-strong" style={{
        padding:'28px 24px',
        width:'100%', maxWidth:430,
        boxShadow:'0 28px 70px rgba(0,0,0,.75)',
        animation:'pop-in .26s ease forwards',
      }} onClick={e => e.stopPropagation()}>

        <div style={{ fontSize:9, color:'#7d786c', letterSpacing:3, marginBottom:5, fontWeight:800 }}>
          {room ? '♛ PRIVATE ROOM TABLE' : 'CREATE TABLE'}
        </div>
        <div className="gold-text serif" style={{ fontSize:24, fontWeight:800, marginBottom: room ? 10 : 22 }}>
          {room ? (room.name || `Room #${room.id}`) : 'New Cash Game'}
        </div>
        {room && (
          <div style={{ fontSize:11, lineHeight:1.5, marginBottom:18, padding:'10px 12px', borderRadius:10,
            color: access?.canSit === false || roomExpired ? '#f0675a' : '#c79bef',
            background: access?.canSit === false || roomExpired ? 'rgba(224,71,59,.1)' : 'rgba(160,108,212,.1)',
            border: `1px solid ${access?.canSit === false || roomExpired ? 'rgba(224,71,59,.32)' : 'rgba(160,108,212,.3)'}` }}>
            {roomExpired
              ? 'This room\'s lease has expired — renew it before opening tables.'
              : access?.gated
                ? `⬡ ${access.hint} Every seat at this table is checked against the gate at buy-in.`
                : 'Open room — any verified player can buy in.'}
          </div>
        )}

        {/* Game type */}
        <div style={{ marginBottom:18 }}>
          <div style={{ fontSize:9, color:'#645f54', letterSpacing:2, marginBottom:9, fontWeight:800 }}>GAME TYPE</div>
          <div style={{ display:'flex', gap:8 }}>
            {GAME_OPTIONS.map(o => (
              <button key={o.v} onClick={() => roomGame === null && setGameType(o.v)} disabled={roomGame !== null && o.v !== roomGame} style={{
                flex:1, padding:'11px 0', borderRadius:10, cursor:'pointer',
                fontFamily:'inherit', fontSize:12, fontWeight:700,
                background: gameType===o.v ? 'linear-gradient(135deg,#26262c,#242428)' : 'transparent',
                border:`1px solid ${gameType===o.v ? 'var(--gold)' : 'var(--border)'}`,
                color: gameType===o.v ? 'var(--gold-pale)' : '#7d786c',
                opacity: roomGame !== null && o.v !== roomGame ? .35 : 1,
                transition:'all .15s',
              }}>{o.label}</button>
            ))}
          </div>
        </div>

        {/* Big Blind */}
        <div style={{ marginBottom:18 }}>
          <div style={{ fontSize:9, color:'#645f54', letterSpacing:2, marginBottom:9, fontWeight:800 }}>BIG BLIND</div>
          <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
            {BLINDS_PRESETS.map(b => (
              <button key={b} onClick={() => { setBigBlind(b); setCustomBB(''); }} style={{
                padding:'8px 15px', borderRadius:8, cursor:'pointer',
                fontFamily:"'JetBrains Mono',monospace", fontSize:12, fontWeight:700,
                background: bigBlind===b && !customBB ? segActive : 'transparent',
                border:`1px solid ${bigBlind===b && !customBB ? 'var(--gold)' : 'var(--border)'}`,
                color: bigBlind===b && !customBB ? 'var(--gold-pale)' : '#7d786c',
                transition:'all .15s',
              }}>{b}</button>
            ))}
            <input
              type="number" placeholder="Custom"
              value={customBB}
              onChange={e => setCustomBB(e.target.value)}
              style={{
                width:84, padding:'8px 11px', borderRadius:8,
                background:'transparent', border:`1px solid ${customBB ? 'var(--gold)' : 'var(--border)'}`,
                color: customBB ? 'var(--gold-pale)' : '#7d786c',
                fontFamily:"'JetBrains Mono',monospace", fontSize:12,
                outline:'none',
              }}
            />
          </div>
        </div>

        {/* Buy-in */}
        <div style={{ marginBottom:18 }}>
          <div style={{ fontSize:9, color:'#645f54', letterSpacing:2, marginBottom:9, fontWeight:800 }}>
            BUY-IN (SALOON)
          </div>
          <input
            type="number" value={buyIn}
            onChange={e => setBuyIn(Number(e.target.value))}
            className="input"
            style={{ width:'100%', padding:'11px 14px', boxSizing:'border-box', fontFamily:"'JetBrains Mono',monospace", fontSize:14 }}
          />
          <div style={{ fontSize:9, color:'#645f54', marginTop:6, fontFamily:"'JetBrains Mono',monospace" }}>
            = {effectiveBB ? Math.round(buyIn / effectiveBB) : 0}× big blind
            {room && (roomMin > 0 || roomMax > 0) && (
              <span> · room allows {roomMin > 0 ? roomMin.toLocaleString() : 'any'} – {roomMax > 0 ? roomMax.toLocaleString() : 'any'}</span>
            )}
          </div>
          {buyInError && (
            <div style={{ fontSize:11, color:'#f0675a', marginTop:8 }}>{buyInError}</div>
          )}
        </div>

        {/* Max players */}
        <div style={{ marginBottom:22 }}>
          <div style={{ fontSize:9, color:'#645f54', letterSpacing:2, marginBottom:9, fontWeight:800 }}>MAX SEATS</div>
          <div style={{ display:'flex', gap:6 }}>
            {seatOptions.map(n => (
              <button key={n} onClick={() => setMaxPlayers(n)} style={{
                flex:1, padding:'9px 0', borderRadius:8, cursor:'pointer',
                fontFamily:"'JetBrains Mono',monospace", fontSize:13, fontWeight:700,
                background: maxPlayers===n ? segActive : 'transparent',
                border:`1px solid ${maxPlayers===n ? 'var(--gold)' : 'var(--border)'}`,
                color: maxPlayers===n ? 'var(--gold-pale)' : '#7d786c',
                transition:'all .15s',
              }}>{n}</button>
            ))}
          </div>
        </div>

        {errorMsg && (
          <div style={{ fontSize:11, color:'#f0675a', marginBottom:14,
            background:'rgba(224,71,59,.1)', border:'1px solid rgba(224,71,59,.32)',
            borderRadius:10, padding:'10px 14px', lineHeight:1.5 }}>
            {errorMsg}
          </div>
        )}

        <div style={{ display:'flex', gap:10 }}>
          <button onClick={onClose} className="btn btn-ghost" style={{ flex:1, padding:'13px', fontSize:12.5 }}>
            Cancel
          </button>
          <button onClick={handleSubmit} disabled={busy || blocked} className="btn btn-gold"
            style={{ flex:2, padding:'13px', fontSize:13.5, opacity: busy || blocked ? .6 : 1,
              cursor: busy || blocked ? 'not-allowed' : 'pointer' }}>
            {busy ? 'Confirming…' : room ? '＋ Open Table in Room' : '＋ Create Table'}
          </button>
        </div>
      </div>
    </div>
  );
}
