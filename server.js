import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Serve static files
app.use(express.static(__dirname));

// In-memory storage for market listings
let marketListings = [];
let salesHistory = []; // Track all historical sales for rolling metrics
let connectedPlayers = new Map();

// Session management
let sessions = new Map(); // { sessionCode: { facilitatorId, createdAt, players: Set(), facilitatorName } }
let playerSessions = new Map(); // { socketId: sessionCode }

const GLOBAL_SESSION_CODE = 'GLOBAL_MARK_19';

// Initialize global session
function initializeGlobalSession() {
    // Delete persistence file if it exists to ensure a fresh start
    const statePath = join(__dirname, 'server_state.json');
    if (fs.existsSync(statePath)) {
        try {
            fs.unlinkSync(statePath);
            console.log('🗑️ Fresh start: deleted old server_state.json');
        } catch (err) {
            console.error('Failed to delete state file:', err);
        }
    }

    sessions.set(GLOBAL_SESSION_CODE, {
        facilitatorId: null,
        facilitatorName: 'System',
        createdAt: Date.now(),
        players: new Set(),
        salesTax: 0,
        reserve: {
            totalCollected: 0,
            categories: {
                salesTax: { total: 0, contributions: [] },
                incomeTax: { total: 0, contributions: [] },
                corporateTax: { total: 0, contributions: [] }
            }
        },
        aiConsumerEnabled: false,
        totalMarketRevenue: 0,
        playerRevenues: {}
    });
}

initializeGlobalSession();

const PRODUCT_COSTS = {
    'smartphone': 410
};

function resetServerState() {
    marketListings = [];
    salesHistory = [];
    connectedPlayers.clear();
    playerSessions.clear();
    
    // Delete persistence file if it exists
    const statePath = join(__dirname, 'server_state.json');
    if (fs.existsSync(statePath)) {
        try {
            fs.unlinkSync(statePath);
            console.log('🗑️ server_state.json deleted for fresh start');
        } catch (err) {
            console.error('Failed to delete state file:', err);
        }
    }

    sessions.set(GLOBAL_SESSION_CODE, {
        facilitatorId: null,
        facilitatorName: 'System',
        createdAt: Date.now(),
        players: new Set(),
        salesTax: 0,
        reserve: {
            totalCollected: 0,
            categories: {
                salesTax: { total: 0, contributions: [] },
                incomeTax: { total: 0, contributions: [] },
                corporateTax: { total: 0, contributions: [] }
            }
        },
        aiConsumerEnabled: false,
        totalMarketRevenue: 0,
        playerRevenues: {}
    });
}

// Generate 19-digit session code (as string to avoid precision loss)
function generateSessionCode() {
    return GLOBAL_SESSION_CODE; // Always return the global code
}

io.on('connection', (socket) => {
    console.log('Player connected:', socket.id);

    // Send current market state to new player
    socket.emit('market:sync', marketListings.filter(l => l.sessionCode === GLOBAL_SESSION_CODE));

    // Send session info if reconnecting facilitator
    socket.emit('session:sync', Array.from(sessions.entries()).map(([code, data]) => ({
        code,
        ...data,
        players: Array.from(data.players)
    })));

    // Handle player info
    socket.on('player:join', (playerData, callback) => {
        const { name, role } = playerData;
        const sessionCode = GLOBAL_SESSION_CODE; // Force global session

        // Link existing session if this is a facilitator reconnecting
        if (role === 'facilitator') {
            const session = sessions.get(sessionCode);
            if (!session.facilitatorId || session.facilitatorName === name) {
                session.facilitatorId = socket.id;
                session.facilitatorName = name;
                console.log(`🎮 Facilitator ${name} claimed the global session`);

                // Send existing session info to the facilitator
                socket.emit('session:sync-active', {
                    code: sessionCode,
                    createdAt: session.createdAt,
                    salesTax: session.salesTax || 0,
                    aiConsumerEnabled: session.aiConsumerEnabled || false,
                    reserve: session.reserve,
                    players: Array.from(session.players).map(pid => {
                        const p = connectedPlayers.get(pid);
                        return {
                            id: pid,
                            name: p?.name || 'Unknown',
                            joinedAt: p?.joinedAt || Date.now()
                        };
                    })
                });
            }
        }

        // Add player to session (Facilitator or Gamer)
        const session = sessions.get(sessionCode);
        session.players.add(socket.id);
        playerSessions.set(socket.id, sessionCode);

        console.log(`✅ ${role.charAt(0).toUpperCase() + role.slice(1)} ${name} joined global session`);

        // Notify facilitator of new player
        if (session.facilitatorId && session.facilitatorId !== socket.id) {
            io.to(session.facilitatorId).emit('session:player-joined', {
                playerId: socket.id,
                playerName: name,
                joinedAt: Date.now()
            });
        }

        connectedPlayers.set(socket.id, {
            name: name,
            role: role,
            joinedAt: Date.now()
        });

        // Broadcast player joined (for facilitators)
        io.emit('player:update', {
            type: 'joined',
            player: connectedPlayers.get(socket.id),
            socketId: socket.id
        });

        // Send session-specific market listings
        const sessionListings = marketListings.filter(l => l.sessionCode === sessionCode);
        socket.emit('market:sync', sessionListings);

        if (callback) {
            callback({
                success: true,
                salesTax: session.salesTax || 0,
                aiConsumerEnabled: session.aiConsumerEnabled || false,
                reserve: session.reserve
            });
        }
    });

    // Generate session code (No longer needed, but kept for compatibility)
    socket.on('session:generate', (facilitatorName, callback) => {
        const sessionCode = GLOBAL_SESSION_CODE;
        const session = sessions.get(sessionCode);
        
        if (!session.facilitatorId) {
            session.facilitatorId = socket.id;
            session.facilitatorName = facilitatorName;
        }

        console.log(`🎮 Global Session accessed: ${sessionCode} by ${facilitatorName}`);

        if (callback) callback({
            success: true,
            sessionCode,
            createdAt: session.createdAt
        });
    });

    // Get session info
    socket.on('session:get-info', (sessionCode, callback) => {
        const session = sessions.get(sessionCode);
        if (!session) {
            if (callback) callback({ success: false, error: 'Session not found' });
            return;
        }

        const playerList = Array.from(session.players).map(playerId => {
            const player = connectedPlayers.get(playerId);
            return {
                id: playerId,
                name: player?.name || 'Unknown',
                joinedAt: player?.joinedAt || Date.now()
            };
        });

        if (callback) callback({
            success: true,
            session: {
                code: sessionCode,
                facilitatorName: session.facilitatorName,
                createdAt: session.createdAt,
                players: playerList,
                playerCount: playerList.length,
                salesTax: session.salesTax || 0
            }
        });
    });

    // Handle economy tax update (facilitator only)
    socket.on('economy:update-tax', (data, callback) => {
        const { sessionCode, newTaxRate } = data;
        const session = sessions.get(sessionCode);

        if (!session || session.facilitatorId !== socket.id) {
            if (callback) callback({ success: false, error: 'Unauthorized or session not found' });
            return;
        }

        const oldTaxRate = session.salesTax || 0;
        session.salesTax = newTaxRate;

        console.log(`💰 Economy update: Sales Tax changed from ${oldTaxRate}% to ${newTaxRate}% in session ${sessionCode}`);

        // Broadcast to all players in the session (facilitator and gamers)
        const updatePackage = {
            newTaxRate,
            oldTaxRate,
            timestamp: Date.now()
        };

        // Send to gamers
        session.players.forEach(playerId => {
            io.to(playerId).emit('economy:tax-changed', updatePackage);
        });

        // Also notify facilitator (self) for UI sync if needed elsewhere
        socket.emit('economy:tax-changed', updatePackage);

        if (callback) callback({ success: true, oldTaxRate, newTaxRate });
    });

    // Handle AI Consumer toggle
    socket.on('economy:toggle-ai-consumer', (data, callback) => {
        const { sessionCode, enabled } = data;
        const session = sessions.get(sessionCode);

        if (!session || session.facilitatorId !== socket.id) {
            if (callback) callback({ success: false, error: 'Unauthorized or session not found' });
            return;
        }

        session.aiConsumerEnabled = enabled;
        console.log(`🤖 AI Consumer ${enabled ? 'ENABLED' : 'DISABLED'} in session ${sessionCode}`);

        // Broadcast to all in session for UI sync
        const update = { enabled, timestamp: Date.now() };
        session.players.forEach(pid => io.to(pid).emit('economy:ai-status-changed', update));
        socket.emit('economy:ai-status-changed', update);

        if (callback) callback({ success: true, enabled });
    });

    // Handle initial reserve sync for facilitator
    socket.on('reserve:get-sync', (sessionCode, callback) => {
        const session = sessions.get(sessionCode);
        if (!session || session.facilitatorId !== socket.id) {
            if (callback) callback({ success: false, error: 'Unauthorized' });
            return;
        }

        if (callback) callback({
            success: true,
            reserve: session.reserve,
            aiConsumerEnabled: session.aiConsumerEnabled
        });
    });

    // Handle new listing
    socket.on('market:list', (listing) => {
        const sessionCode = playerSessions.get(socket.id);

        const session = sessions.get(sessionCode);
        const currentTax = session ? (session.salesTax || 0) : 0;

        // Validation to prevent astronomical numbers
        if (listing.qty > 1000000 || listing.price > 10000000) {
            console.warn(`🛑 Invalid listing attempt by ${socket.id}: qty=${listing.qty}, price=${listing.price}`);
            return;
        }

        const newListing = {
            ...listing,
            id: `${socket.id}_${Date.now()}`,
            playerId: socket.id,
            playerName: connectedPlayers.get(socket.id)?.name || 'Unknown',
            listedAt: Date.now(),
            sessionCode: sessionCode,
            salesTax: currentTax
        };

        marketListings.push(newListing);

        // Broadcast only to players in same session
        if (sessionCode && sessions.has(sessionCode)) {
            const session = sessions.get(sessionCode);
            session.players.forEach(playerId => {
                io.to(playerId).emit('market:new-listing', newListing);
            });
        }

        console.log(`New listing: ${newListing.name} by ${newListing.playerName} in session ${sessionCode}`);
    });

    // Handle listing cancellation
    socket.on('market:cancel', (listingId) => {
        const index = marketListings.findIndex(l => l.id === listingId);
        if (index !== -1) {
            const listing = marketListings[index];

            // Only allow owner to cancel
            if (listing.playerId === socket.id) {
                marketListings.splice(index, 1);
                io.emit('market:listing-cancelled', listingId);
                console.log(`Listing cancelled: ${listingId}`);
            }
        }
    });

    // Handle sale collection
    socket.on('market:collect', (listingId) => {
        const index = marketListings.findIndex(l => l.id === listingId);
        if (index !== -1) {
            const listing = marketListings[index];

            // Only allow owner to collect
            if (listing.playerId === socket.id && listing.status === 'Sold') {
                marketListings.splice(index, 1);
                io.emit('market:listing-collected', listingId);
                console.log(`Sale collected: ${listingId}`);
            }
        }
    });

    // Simulate market sales (facilitator can trigger this manually)
    socket.on('market:trigger-sale', (listingId) => {
        processSale(listingId, 'Manual');
    });

    // Handle history clearing (facilitator only)
    socket.on('market:clear-history', () => {
        const sessionCode = playerSessions.get(socket.id);
        const session = sessions.get(sessionCode);
        
        if (session && session.facilitatorId === socket.id) {
            // Remove all items that are not 'Listed' (i.e. Sold or Cancelled items waiting for collection)
            // Or if the user wants a TOTAL clear of the log, we can just empty it.
            // But 'Listed' items are active trades. Let's keep ONLY 'Listed' items.
            marketListings = marketListings.filter(l => l.status === 'Listed');
            
            // Broadcast to everyone that history is cleared
            io.emit('market:history-cleared');
            console.log(`🧹 Market history cleared by facilitator in session ${sessionCode}`);
        }
    });

    // Helper to process a sale with tax
    function processSale(listingId, buyerName = 'Consumer') {
        const listing = marketListings.find(l => l.id === listingId);
        if (listing && listing.status === 'Listed') {
            const sessionCode = listing.sessionCode;
            const session = sessions.get(sessionCode);

            listing.status = 'Sold';
            listing.soldAt = Date.now();
            listing.buyerName = buyerName;

            let taxAmount = 0;
            let totalAmount = listing.qty * listing.price;
            let netAmount = totalAmount;

            // Calculate financial metrics
            let profitMargin = 0;
            let marketShare = 0;
            
            if (session) {
                const taxRate = session.salesTax || 0;
                taxAmount = Math.floor(totalAmount * (taxRate / 100));
                netAmount = totalAmount - taxAmount;

                // 1. PROFIT MARGIN (per transaction)
                // Formula: ((ListingPrice * (1 - SalesTax/100) - UnitCost) / (ListingPrice * (1 - SalesTax/100))) * 100
                const unitCost = PRODUCT_COSTS[listing.name.toLowerCase()] || 410;
                const netPrice = listing.price * (1 - taxRate / 100);
                
                if (netPrice > 0) {
                    profitMargin = ((netPrice - unitCost) / netPrice) * 100;
                } else {
                    profitMargin = -100; // Handle edge case where tax is 100% or price is 0
                }

                // Add to sales history for rolling metrics
                const saleRecord = {
                    ...listing,
                    status: 'Sold',
                    soldAt: Date.now(),
                    buyerName: buyerName
                };
                salesHistory.push(saleRecord);

                // 2. MARKET SHARE (rolling last 60 seconds)
                const currentTime = Date.now();
                const sixtySecondsAgo = currentTime - 60000;

                // Prune sales history older than 5 minutes to keep it performant
                const fiveMinutesAgo = currentTime - 300000;
                salesHistory = salesHistory.filter(s => s.soldAt >= fiveMinutesAgo);

                // Get all sales in this session in the last 60 seconds from history
                const recentSales = salesHistory.filter(s => 
                    s.sessionCode === sessionCode && 
                    s.soldAt >= sixtySecondsAgo
                );

                const totalMarketRevenue60s = recentSales.reduce((sum, s) => sum + (s.qty * s.price), 0);
                const playerRevenue60s = recentSales
                    .filter(s => s.playerId === listing.playerId)
                    .reduce((sum, s) => sum + (s.qty * s.price), 0);

                if (totalMarketRevenue60s > 0) {
                    marketShare = (playerRevenue60s / totalMarketRevenue60s) * 100;
                }

                if (taxAmount > 0) {
                    // Update reserve
                    session.reserve.totalCollected += taxAmount;
                    session.reserve.categories.salesTax.total += taxAmount;

                    // Track contribution
                    const playerContribution = session.reserve.categories.salesTax.contributions.find(c => c.playerId === listing.playerId);
                    if (playerContribution) {
                        playerContribution.amount += taxAmount;
                        playerContribution.lastContributed = Date.now();
                    } else {
                        session.reserve.categories.salesTax.contributions.push({
                            playerId: listing.playerId,
                            playerName: listing.playerName,
                            amount: taxAmount,
                            lastContributed: Date.now()
                        });
                    }

                    // Notify facilitator of reserve update
                    io.to(session.facilitatorId).emit('reserve:update', session.reserve);
                }
            }

            // Broadcast sold event with financial breakdown
            io.emit('market:listing-sold', {
                ...listing,
                taxAmount,
                netAmount,
                totalAmount,
                profitMargin: profitMargin.toFixed(2),
                marketShare: marketShare.toFixed(2)
            });

            console.log(`Listing sold: ${listing.name} by ${listing.playerName}. Total: $${totalAmount}, Tax: $${taxAmount}, Profit Margin: ${profitMargin.toFixed(2)}%, Market Share (60s): ${marketShare.toFixed(2)}%`);
        }
    }

    // AI Consumer Process
    setInterval(() => {
        sessions.forEach((session, sessionCode) => {
            if (session.aiConsumerEnabled) {
                // Find items in this session that are still 'Listed'
                const sessionListings = marketListings.filter(l => l.sessionCode === sessionCode && l.status === 'Listed');

                if (sessionListings.length > 0) {
                    // Weighted random selection: Cheaper items have a higher probability of being chosen
                    // This simulates more realistic consumer behavior
                    let totalWeight = 0;
                    sessionListings.forEach(l => {
                        totalWeight += (1 / l.price);
                    });

                    let randomWeight = Math.random() * totalWeight;
                    let selectedListing = sessionListings[0];

                    for (const listing of sessionListings) {
                        randomWeight -= (1 / listing.price);
                        if (randomWeight <= 0) {
                            selectedListing = listing;
                            break;
                        }
                    }

                    console.log(`🤖 AI Consumer comparing prices and buying cheaper option: ${selectedListing.name} ($${selectedListing.price}) in session ${sessionCode}`);
                    processSale(selectedListing.id, 'AI Consumer');
                }
            }
        });
    }, 8000); // Check every 8 seconds (slightly less frequent)

    // Handle session termination (facilitator only)
    socket.on('session:end', () => {
        const session = sessions.get(GLOBAL_SESSION_CODE);
        if (session && session.facilitatorId === socket.id) {
            console.log(`🛑 Session ended by facilitator ${session.facilitatorName}. Resetting everything.`);
            resetServerState();
            io.emit('session:reset');
        }
    });

    // Handle disconnection
    socket.on('disconnect', () => {
        const player = connectedPlayers.get(socket.id);
        if (player) {
            console.log(`Player disconnected: ${player.name}`);

            // Remove from session
            const sessionCode = playerSessions.get(socket.id);
            if (sessionCode && sessions.has(sessionCode)) {
                const session = sessions.get(sessionCode);
                session.players.delete(socket.id);

                // Notify facilitator
                io.to(session.facilitatorId).emit('session:player-left', {
                    playerId: socket.id,
                    playerName: player.name
                });

                // Clean up session if facilitator disconnects
                if (socket.id === session.facilitatorId) {
                    console.log(`🎮 Facilitator disconnected from session ${sessionCode}. Session kept active for reconnection.`);
                    // We no longer delete the session immediately to allow re-claiming
                    // sessions.delete(sessionCode); 
                }
            }
            playerSessions.delete(socket.id);

            // Remove player's listings
            marketListings = marketListings.filter(l => l.playerId !== socket.id);

            // Sync market to session players only
            if (sessionCode && sessions.has(sessionCode)) {
                const session = sessions.get(sessionCode);
                const sessionListings = marketListings.filter(l => l.sessionCode === sessionCode);
                session.players.forEach(playerId => {
                    io.to(playerId).emit('market:sync', sessionListings);
                });
                io.to(session.facilitatorId).emit('market:sync', sessionListings);
            }

            connectedPlayers.delete(socket.id);

            // Broadcast player left
            io.emit('player:update', {
                type: 'left',
                socketId: socket.id
            });
        }
    });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
    console.log(`🚀 Factory Game Server running on http://localhost:${PORT}`);
    console.log(`📊 Real-time marketplace is LIVE`);
});
