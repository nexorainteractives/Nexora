
(function() {

    const WS_URL = 'wss://c31r4obfah.execute-api.us-east-2.amazonaws.com/production';

    let ws = null;
    let currentUsername = '';
    let currentRoomCode = '';
    let isRestoringState = false;
    let roomUsers = []; // Track users in the current room
    let roomValidationTimeout = null; // Track room validation for join attempts
    let roomOwner = ''; // Track who created the room
    let userJoinTimes = {}; // Track when each user joined
    let myConnectionId = null; // Store our WebSocket connection ID
    let presenceAnnouncedTo = new Set(); // Track users we've already announced presence to
    const PUBLIC_ROOM_CODE = '000000'; // Special room code for public chat - using 6-digit format required by server

    const CHATROOM_STATE_KEY = 'nexora_circle_state';
    const USERNAME_COOKIE_KEY = 'nexora_circle_username';

    // Idle timeout - disconnect WebSocket after 5 minutes of inactivity to save costs
    const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
    let idleTimer = null;
    let idleDisconnected = false;

    function resetIdleTimer() {
        if (idleDisconnected) {
            idleDisconnected = false;
            removeIdleBanner();
            if (currentRoomCode && currentUsername) {
                connectWebSocket(false, true);
            }
            return;
        }
        clearTimeout(idleTimer);
        if (ws && ws.readyState === WebSocket.OPEN) {
            idleTimer = setTimeout(idleDisconnect, IDLE_TIMEOUT_MS);
        }
    }

    function idleDisconnect() {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        idleDisconnected = true;
        ws.send(JSON.stringify({
            action: 'sendMessage',
            roomCode: currentRoomCode,
            username: currentUsername,
            message: '::LEAVE::'
        }));
        ws.close();
        ws = null;
        showIdleBanner();
    }

    function showIdleBanner() {
        if (document.getElementById('idleBanner')) return;
        var banner = document.createElement('div');
        banner.id = 'idleBanner';
        banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:9999;background:var(--color-warning, #e6a817);color:#000;text-align:center;padding:10px 16px;font-size:14px;font-weight:600;cursor:pointer;';
        banner.textContent = 'Disconnected due to inactivity. Click anywhere or type to reconnect.';
        document.body.appendChild(banner);
    }

    function removeIdleBanner() {
        var banner = document.getElementById('idleBanner');
        if (banner) banner.remove();
    }

    function startIdleTracking() {
        var events = ['keydown', 'mousedown', 'touchstart', 'scroll'];
        events.forEach(function(evt) {
            document.addEventListener(evt, resetIdleTimer, { passive: true });
        });
        resetIdleTimer();
    }

    function stopIdleTracking() {
        clearTimeout(idleTimer);
        idleTimer = null;
        idleDisconnected = false;
        removeIdleBanner();
        var events = ['keydown', 'mousedown', 'touchstart', 'scroll'];
        events.forEach(function(evt) {
            document.removeEventListener(evt, resetIdleTimer);
        });
    }

    function saveUsernameToCookie(username) {

        document.cookie = `${USERNAME_COOKIE_KEY}=${encodeURIComponent(username)}; path=/; SameSite=Strict`;
    }

    function getUsernameFromCookie() {
        const cookies = document.cookie.split(';');
        for (let cookie of cookies) {
            const [name, value] = cookie.trim().split('=');
            if (name === USERNAME_COOKIE_KEY) {
                return decodeURIComponent(value);
            }
        }
        return '';
    }

    /**
     * Get the username to use - prioritizes logged-in account username
     */
    function getDefaultUsername() {
        // Check if user is logged in with an account
        if (window.NexoraAuth && window.NexoraAuth.isLoggedIn()) {
            const session = window.NexoraAuth.getSession();
            if (session && session.username) {
                return session.username;
            }
        }
        // Fall back to saved username from cookie
        return getUsernameFromCookie();
    }

    /**
     * Check if current username is from logged-in account
     */
    function isUsingAccountUsername() {
        return window.NexoraAuth && window.NexoraAuth.isLoggedIn();
    }

    /**
     * Show account creation prompt modal for guest users
     */
    function showAccountPrompt() {
        // Account prompt removed  no-op
        return;
    }

    function loadSavedUsername() {
        const defaultUsername = getDefaultUsername();
        const isFromAccount = isUsingAccountUsername();
        
        if (defaultUsername) {
            const joinInput = document.getElementById('joinUsernameInput');
            const createInput = document.getElementById('createUsernameInput');
            const publicInput = document.getElementById('publicUsernameInput');
            
            // Set the username value
            if (joinInput) {
                joinInput.value = defaultUsername;
                if (isFromAccount) {
                    joinInput.readOnly = true;
                    joinInput.placeholder = 'Using account username';
                    joinInput.style.opacity = '0.7';
                } else {
                    joinInput.readOnly = false;
                    joinInput.placeholder = 'Enter your username';
                    joinInput.style.opacity = '1';
                }
            }
            if (createInput) {
                createInput.value = defaultUsername;
                if (isFromAccount) {
                    createInput.readOnly = true;
                    createInput.placeholder = 'Using account username';
                    createInput.style.opacity = '0.7';
                } else {
                    createInput.readOnly = false;
                    createInput.placeholder = 'Enter your username';
                    createInput.style.opacity = '1';
                }
            }
            if (publicInput) {
                publicInput.value = defaultUsername;
                if (isFromAccount) {
                    publicInput.readOnly = true;
                    publicInput.placeholder = 'Using account username';
                    publicInput.style.opacity = '0.7';
                } else {
                    publicInput.readOnly = false;
                    publicInput.placeholder = 'Enter your username';
                    publicInput.style.opacity = '1';
                }
            }
        }
    }

    if (window.NexoraCircle && window.NexoraCircle.initialized) {
        // Clean up old WebSocket before re-initializing
        if (typeof window.NexoraCircle._cleanup === 'function') {
            window.NexoraCircle._cleanup();
        }
        window.NexoraCircle.initialized = false;
    }

function saveChatroomState() {
        if (currentRoomCode && currentUsername) {
        const messagesDiv = document.getElementById('messages');
        const chatScreen = document.getElementById('chatScreen');
        const isInChat = chatScreen?.classList.contains('active') || false;
                const state = {
            username: currentUsername,
            roomCode: currentRoomCode,
            messagesHTML: messagesDiv ? messagesDiv.innerHTML : '',
            scrollPosition: messagesDiv ? messagesDiv.scrollTop : 0,
            isInChat: isInChat,
            roomUsers: roomUsers,
            roomOwner: roomOwner,
            userJoinTimes: userJoinTimes,
            timestamp: Date.now()
        };
        sessionStorage.setItem(CHATROOM_STATE_KEY, JSON.stringify(state));
    }
}

function restoreChatroomState() {
        try {
        const stateJSON = sessionStorage.getItem(CHATROOM_STATE_KEY);
                if (!stateJSON) {
                        return false;
        }
        
        const state = JSON.parse(stateJSON);
                if (Date.now() - state.timestamp > 3600000) {
                        sessionStorage.removeItem(CHATROOM_STATE_KEY);
            return false;
        }
        
        currentUsername = state.username;
        currentRoomCode = state.roomCode;
                if (state.roomUsers) {
            roomUsers = state.roomUsers;
                    }
        if (state.roomOwner) {
            roomOwner = state.roomOwner;
                    }
        if (state.userJoinTimes) {
            userJoinTimes = state.userJoinTimes;
                    }
        
        if (state.isInChat) {
                        isRestoringState = true;

            const messagesDiv = document.getElementById('messages');
            if (messagesDiv) {
                messagesDiv.innerHTML = state.messagesHTML;
                setTimeout(() => {
                    messagesDiv.scrollTop = messagesDiv.scrollHeight;
                }, 50);
            }
            
            document.getElementById('loginScreen').classList.add('hidden');
            document.getElementById('chatScreen').classList.add('active');
            document.getElementById('headerRoomCode').textContent = `Room Code: ${currentRoomCode}`;
            document.getElementById('largeRoomCode').textContent = currentRoomCode;

            setTimeout(() => {
                const messageInput = document.getElementById('messageInput');
                if (messageInput) {
                    messageInput.value = '';
                }
            }, 100);

            updateUsersList();

            // Delay WS connect to let server process old connection disconnect
            setTimeout(() => {
                connectWebSocket(false, true);
            }, 400);
            setTimeout(() => {
                isRestoringState = false;
            }, 1200);
            
            return true;
        }
        
        return false;
    } catch (e) {
                return false;
    }
}

function generateRoomCode() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

function showChoiceScreen() {

    const messageInput = document.getElementById('messageInput');
    if (messageInput) {
        messageInput.value = '';
    }
    
    document.getElementById('choiceScreen').classList.remove('hidden');
    document.getElementById('joinForm').classList.remove('active');
    document.getElementById('createForm').classList.remove('active');
    const publicForm = document.getElementById('publicForm');
    if (publicForm) publicForm.classList.remove('active');
}

function showJoinForm() {
    document.getElementById('choiceScreen').classList.add('hidden');
    document.getElementById('joinForm').classList.add('active');
    document.getElementById('createForm').classList.remove('active');
    const publicForm = document.getElementById('publicForm');
    if (publicForm) publicForm.classList.remove('active');

    loadSavedUsername();

    setTimeout(() => document.getElementById('joinUsernameInput').focus(), 100);
}

function showCreateForm() {
    document.getElementById('choiceScreen').classList.add('hidden');
    document.getElementById('createForm').classList.add('active');
    document.getElementById('joinForm').classList.remove('active');
    const publicForm = document.getElementById('publicForm');
    if (publicForm) publicForm.classList.remove('active');

    loadSavedUsername();

    setTimeout(() => document.getElementById('createUsernameInput').focus(), 100);
}

function joinPublicChat() {
    document.getElementById('choiceScreen').classList.add('hidden');
    document.getElementById('joinForm').classList.remove('active');
    document.getElementById('createForm').classList.remove('active');
    const publicForm = document.getElementById('publicForm');
    if (publicForm) {
        publicForm.classList.add('active');

        loadSavedUsername();

        setTimeout(() => {
            const publicInput = document.getElementById('publicUsernameInput');
            if (publicInput) publicInput.focus();
        }, 100);
    }
}

function joinPublicChatWithUsername() {
    // Use account username if logged in, otherwise use input value
    let username;
    if (isUsingAccountUsername()) {
        username = getDefaultUsername();
    } else {
        username = document.getElementById('publicUsernameInput').value.trim();
    }
    
    if (!username) {
        if (window.NexoraNotify) NexoraNotify.warning('Please enter a username');
        return;
    }
    if (!isUsingAccountUsername() && !isUsernameAllowed(username)) return;
    
    currentUsername = username;
    currentRoomCode = PUBLIC_ROOM_CODE;
    roomOwner = ''; // No owner in public chat
    
    // Only save to cookie if not using account username
    if (!isUsingAccountUsername()) {
        saveUsernameToCookie(username);
    }
    
    connectWebSocket();
}

function createRoom() {
    // Use account username if logged in, otherwise use input value
    let username;
    if (isUsingAccountUsername()) {
        username = getDefaultUsername();
    } else {
        username = document.getElementById('createUsernameInput').value.trim();
    }
    
    if (!username) {
        if (window.NexoraNotify) NexoraNotify.warning('Please enter a username');
        return;
    }
    if (!isUsingAccountUsername() && !isUsernameAllowed(username)) return;

    currentUsername = username;
    currentRoomCode = generateRoomCode();
    roomOwner = username; // Set the creator as the owner

    sessionStorage.setItem(`circle_owner_${currentRoomCode}`, username);
    
    // Only save to cookie if not using account username
    if (!isUsingAccountUsername()) {
        saveUsernameToCookie(username);
    }
    
    connectWebSocket(true); // Pass true to indicate room creation
}

function joinRoom() {
    // Use account username if logged in, otherwise use input value
    let username;
    if (isUsingAccountUsername()) {
        username = getDefaultUsername();
    } else {
        username = document.getElementById('joinUsernameInput').value.trim();
    }
    
    const roomCode = document.getElementById('roomCodeInput').value.trim().toUpperCase();
    
    if (!username || !roomCode) {
        if (window.NexoraNotify) NexoraNotify.warning('Please enter both username and circle code');
        return;
    }
    if (!isUsingAccountUsername() && !isUsernameAllowed(username)) return;

    currentUsername = username;
    currentRoomCode = roomCode;
    roomOwner = ''; // Reset - will be learned from host's PRESENCE message
    
    // Only save to cookie if not using account username
    if (!isUsingAccountUsername()) {
        saveUsernameToCookie(username);
    }
    
    connectWebSocket(false, false, true); // Pass true for isJoining to validate room exists
}

function connectWebSocket(isCreatingRoom = false, isReconnecting = false, isJoining = false) {
    let _wsOpened = false;

    if (ws) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            // Silence old handlers before closing to prevent stale error/close events
            ws.onerror = null;
            ws.onclose = null;
            ws.onmessage = null;
            ws.close();
        }
        ws = null;
    }
    
    // Reuse existing WebSocket if returning to chatroom (e.g., via notification click)
    if (isReconnecting && window._nexoraCirclePendingWs && 
        window._nexoraCirclePendingWs.readyState === WebSocket.OPEN) {
        ws = window._nexoraCirclePendingWs;
        window._nexoraCirclePendingWs = null;
        // Already in the room — just send a presence ping
        setTimeout(() => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                    action: 'sendMessage',
                    roomCode: currentRoomCode,
                    username: currentUsername,
                    message: `::PRESENCE::${roomOwner || ''}::${userJoinTimes[currentUsername]}`
                }));
            }
        }, 100);
    } else {
        if (window._nexoraCirclePendingWs) {
            window._nexoraCirclePendingWs.onerror = null;
            window._nexoraCirclePendingWs.onclose = null;
            window._nexoraCirclePendingWs.onmessage = null;
            try { window._nexoraCirclePendingWs.close(); } catch(e) {}
            window._nexoraCirclePendingWs = null;
        }
        ws = new WebSocket(WS_URL);
    
    ws.onopen = () => {
        _wsOpened = true;

        // Include the auth token and isCreating flag so the WebSocket
        // Lambda can distinguish opening a brand-new room (never rejected)
        // from joining an existing one (may be rejected with
        // { type: 'error', error: 'ROOM_FULL' } once it hits 10 members).
        let _authToken = null;
        try {
            const s = window.NexoraAuth && window.NexoraAuth.getSession && window.NexoraAuth.getSession();
            _authToken = (s && s.token) || null;
        } catch (_) {}

        ws.send(JSON.stringify({
            action: 'joinRoom',
            roomCode: currentRoomCode,
            username: currentUsername,
            status: 'ACTIVE',
            token: _authToken,
            isCreating: !!isCreatingRoom
        }));

        if (!roomUsers.includes(currentUsername)) {
            roomUsers = [currentUsername];
            userJoinTimes[currentUsername] = Date.now();
                                } else {
                                }

        if (isJoining && !isCreatingRoom) {
                        roomValidationTimeout = setTimeout(() => {

                if (roomUsers.length === 1 && roomUsers[0] === currentUsername) {
                                        if (window.NexoraNotify) NexoraNotify.error('Circle code "' + currentRoomCode + '" does not exist. Please check the code and try again.');
                    if (ws) {
                        ws.close();
                    }
                    leaveChat();
                }
            }, 3500); // Increased to 3.5 seconds to allow for presence responses
        }

        setTimeout(() => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                    action: 'sendMessage',
                    roomCode: currentRoomCode,
                    username: currentUsername,
                    message: `::PRESENCE::${roomOwner || ''}::${userJoinTimes[currentUsername]}`
                }));
                            }
        }, 300);
        
        if (!isReconnecting) {
            showChatScreen();
        }

        startIdleTracking();

        if (isCreatingRoom) {
            setTimeout(() => {
                toggleRoomCodeOverlay();
            }, 300); // Small delay to ensure chat screen is visible first
        }
    };
    } // end else (new WebSocket)
    
    // Always rebind handlers to current closure (whether reused or new WS)
    ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        // Reset idle timer on any incoming message
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = setTimeout(idleDisconnect, IDLE_TIMEOUT_MS); }

        if (isRestoringState && data.type !== 'error') {
                        return;
        }
        
        // Server broadcasts room capacity state (member count) so the
        // sidebar can render "N/10". Public room never gets this.
        if (data.type === 'roomState') {
            window.NexoraCircleState = window.NexoraCircleState || {};
            window.NexoraCircleState.limit = data.limit;
            try { updateUsersList(); } catch (_) {}
            return;
        }

                                if (data.type === 'error') {
            if (data.error === 'ROOM_FULL') {
                // Server rejected the join because the room already has
                // the maximum of 10 members.
                if (ws) { try { ws.close(); } catch (_) {} ws = null; }

                const attemptedRoomCode = currentRoomCode;
                roomUsers = [];
                currentUsername = '';
                currentRoomCode = '';
                roomOwner = '';
                userJoinTimes = {};
                presenceAnnouncedTo.clear();

                document.getElementById('chatScreen')?.classList.remove('active');
                document.getElementById('loginScreen')?.classList.remove('hidden');

                if (window.NexoraNotify) {
                    NexoraNotify.error(data.message || 'This Circle is full (maximum ' + (data.limit || 10) + ' members).');
                }
                return;
            }
            if (data.error === 'USERNAME_CONFLICT') {
                                const conflictingUsername = currentUsername;
                const conflictingRoomCode = currentRoomCode;
                
                if (window.NexoraNotify) NexoraNotify.error(data.message);

                if (ws) {
                    ws.close();
                    ws = null;
                }

                if (conflictingRoomCode === PUBLIC_ROOM_CODE) {

                    document.getElementById('chatScreen').classList.remove('active');
                    document.getElementById('loginScreen').classList.remove('hidden');
                    joinPublicChat();

                    setTimeout(() => {
                        const input = document.getElementById('publicUsernameInput');
                        if (input) {
                            input.value = conflictingUsername + Math.floor(Math.random() * 100);
                            input.select();
                            input.focus();
                        }
                    }, 100);
                } else if (conflictingRoomCode) {

                    document.getElementById('chatScreen').classList.remove('active');
                    document.getElementById('loginScreen').classList.remove('hidden');
                    showJoinForm();

                    setTimeout(() => {
                        const roomInput = document.getElementById('roomCodeInput');
                        const usernameInput = document.getElementById('joinUsernameInput');
                        if (roomInput) roomInput.value = conflictingRoomCode;
                        if (usernameInput) {
                            usernameInput.value = conflictingUsername + Math.floor(Math.random() * 100);
                            usernameInput.select();
                            usernameInput.focus();
                        }
                    }, 100);
                }

                roomUsers = [];
                currentUsername = '';
                currentRoomCode = '';
                roomOwner = '';
                userJoinTimes = {};
                presenceAnnouncedTo.clear();
                
                return;
            }
                        return;
        }

        // Handle server error messages (have message but no username)
        if (data.message && !data.username) {
            console.warn('[Chatroom] Server message:', data.message);
            if (data.connectionId) {
                console.debug('[Chatroom] Connection ID:', data.connectionId);
            }
            // Don't display these as chat messages
            return;
        }

        // Check if this is a chat message (must have both message and username)
        if (data.message && data.username) {
            const username = data.username;
            const messageText = data.message;

            if (messageText.startsWith('::PRESENCE::')) {
                const parts = messageText.split('::');
                const ownerInfo = parts[2] || '';
                const joinTime = parseInt(parts[3]) || Date.now();
                
                                                if (roomValidationTimeout) {
                    clearTimeout(roomValidationTimeout);
                    roomValidationTimeout = null;
                                    }

                // Only set owner if NOT in public chat
                if (ownerInfo && currentRoomCode !== PUBLIC_ROOM_CODE) {
                    if (!roomOwner || roomOwner !== ownerInfo) {
                        roomOwner = ownerInfo;
                                            }
                }

                const isNewUser = !roomUsers.includes(username);

                if (isNewUser) {
                    roomUsers.push(username);
                    userJoinTimes[username] = joinTime;
                                                            updateUsersList();

                    if (username !== currentUsername) {


                        const isExistingOwner = (username === ownerInfo && ownerInfo);
                        if (!isExistingOwner) {
                            addSystemMessage(`${username} joined the chat`);
                        }
                    }
                } else {

                                        updateUsersList();
                }


                if (username !== currentUsername && !presenceAnnouncedTo.has(username)) {
                    presenceAnnouncedTo.add(username);
                    setTimeout(() => {
                        if (ws && ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({
                                action: 'sendMessage',
                                roomCode: currentRoomCode,
                                username: currentUsername,
                                message: `::PRESENCE::${roomOwner || ''}::${userJoinTimes[currentUsername]}`
                            }));
                        }
                    }, 200);
                }
                
                return; // Don't display this message
            }

            if (messageText === '::LEAVE::') {
                                if (roomUsers.includes(username)) {

                    const ownerLeaving = (username === roomOwner) && (currentRoomCode !== PUBLIC_ROOM_CODE);
                    
                    roomUsers = roomUsers.filter(u => u !== username);
                    delete userJoinTimes[username];

                    if (ownerLeaving && roomUsers.length > 0 && currentRoomCode !== PUBLIC_ROOM_CODE) {

                        const oldestUser = roomUsers.reduce((oldest, user) => {
                            return (userJoinTimes[user] || Infinity) < (userJoinTimes[oldest] || Infinity) ? user : oldest;
                        });
                        
                        const oldOwner = roomOwner;
                        roomOwner = oldestUser;
                                                sessionStorage.setItem(`circle_owner_${currentRoomCode}`, oldestUser);

                        if (ws && ws.readyState === WebSocket.OPEN) {
                            ws.send(JSON.stringify({
                                action: 'sendMessage',
                                roomCode: currentRoomCode,
                                username: currentUsername,
                                message: `::OWNER_CHANGE::${oldestUser}`
                            }));
                        }
                        
                        if (oldestUser === currentUsername) {
                            addSystemMessage('You are now the circle owner!');
                        } else {
                            addSystemMessage(`${oldestUser} is now the circle owner`);
                        }
                    }
                    
                    updateUsersList();
                    if (username !== currentUsername) {
                        addSystemMessage(`${username} left the chat`);
                    }
                }
                return; // Don't display this message
            }

            if (messageText.startsWith('::OWNER_CHANGE::')) {
                const newOwner = messageText.split('::OWNER_CHANGE::')[1];
                                roomOwner = newOwner;

                sessionStorage.setItem(`circle_owner_${currentRoomCode}`, newOwner);
                
                updateUsersList();
                return; // Don't display this message
            }

            // Validate message data before displaying
            if (!username || username === 'undefined') {
                console.error('[Chatroom] Invalid username in message:', data);
                return;
            }

            // Skip echo of own messages — already displayed optimistically when sent
            if (username === currentUsername) return;
            
            displayMessage(username, messageText, data.timestamp, false);
        }
    };
    
    ws.onerror = (error) => {
        // Only show error if the connection never successfully opened
        if (!isReconnecting && !_wsOpened) {
            if (window.NexoraNotify) NexoraNotify.error('Connection error. Please try again.');
        }
    };
    
    ws.onclose = () => {

        if (!isReconnecting) {
                    }
    };
}

window.addEventListener('beforeunload', () => {
    if (ws && ws.readyState === WebSocket.OPEN && currentRoomCode && currentUsername) {

        ws.send(JSON.stringify({
            action: 'sendMessage',
            roomCode: currentRoomCode,
            username: currentUsername,
            message: '::LEAVE::'
        }));
            }
});

function leaveChat() {
    stopIdleTracking();

    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
            action: 'sendMessage',
            roomCode: currentRoomCode,
            username: currentUsername,
            message: '::LEAVE::'
        }));
    }

    if (ws) {
        ws.close();
        ws = null;
    }

    roomUsers = [];
    currentUsername = '';
    currentRoomCode = '';
    roomOwner = '';
    userJoinTimes = {};
    presenceAnnouncedTo.clear(); // Clear presence tracking

    sessionStorage.removeItem(CHATROOM_STATE_KEY);

    const messagesDiv = document.getElementById('messages');
    if (messagesDiv) {
        messagesDiv.innerHTML = '';
    }

    const messageInput = document.getElementById('messageInput');
    if (messageInput) {
        messageInput.value = '';
    }

    const roomCodeElement = document.getElementById('headerRoomCode');
    if (roomCodeElement) {
        roomCodeElement.textContent = '';
        roomCodeElement.style.display = 'none';
    }

    document.getElementById('chatScreen').classList.remove('active');
    document.getElementById('loginScreen').classList.remove('hidden');

    const sidebar = document.getElementById('usersSidebar');
    if (sidebar) {

    }
    
    showChoiceScreen();
}

function showChatScreen() {
    document.getElementById('loginScreen').classList.add('hidden');
    document.getElementById('chatScreen').classList.add('active');

    if (!isRestoringState) {
        const messagesDiv = document.getElementById('messages');
        if (messagesDiv) {
            messagesDiv.innerHTML = '';
            showRulesNotice();
        }
    }

    const messageInput = document.getElementById('messageInput');
    if (messageInput) {
        messageInput.value = '';
    }
    applyMuteUi();

    const sidebar = document.getElementById('usersSidebar');
    if (sidebar) {
    }

    updateUsersList();
    
    const roomCodeElement = document.getElementById('headerRoomCode');

    const railTitle = document.querySelector('.cr-rail-brand h1');
    if (currentRoomCode === PUBLIC_ROOM_CODE) {
        roomCodeElement.textContent = '';  // Hide room code for public chat
        roomCodeElement.style.display = 'none';
        document.getElementById('largeRoomCode').textContent = 'PUBLIC CIRCLE';
        if (railTitle) railTitle.textContent = 'Public Circle';
    } else {
        roomCodeElement.textContent = `Circle Code: ${currentRoomCode}`;
        roomCodeElement.style.display = 'inline-block';
        document.getElementById('largeRoomCode').textContent = currentRoomCode;
        if (railTitle) railTitle.textContent = 'Private Circle';
    }

    if (!roomUsers.includes(currentUsername)) {
        roomUsers.push(currentUsername);
    }
    updateUsersList();

    setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
                action: 'requestUserList',
                roomCode: currentRoomCode
            }));
        }
    }, 500);
}

function toggleRoomCodeOverlay() {
    const overlay = document.getElementById('roomCodeOverlay');
    overlay.classList.toggle('active');
}

/* ───────────────────────── Moderation ─────────────────────────
 * Word lists and detectors live in js/chat-filter.js. This part decides
 * what happens: censoring, blocking severe messages, strikes and timed
 * mutes, spam limits, blocking/reporting users and safety notices.
 * Everything runs in the browser; a server-side check would be needed to
 * stop people who use a modified page. */
const MAX_MESSAGE_LENGTH = 500;
const RATE_LIMIT_COUNT = 5;              // at most 5 messages...
const RATE_LIMIT_WINDOW_MS = 5000;       // ...every 5 seconds
const DUPLICATE_LIMIT = 2;               // same message at most twice...
const DUPLICATE_WINDOW_MS = 30000;       // ...every 30 seconds
const STRIKE_WINDOW_MS = 10 * 60 * 1000; // strikes expire after 10 minutes
const STRIKES_TO_MUTE = 4;               // 4 strikes in that window = mute
const SEVERE_STRIKES = 2;                // slurs/threats count double
const BASE_MUTE_MS = 60 * 1000;          // first mute 1 minute, then doubles
const MAX_MUTE_MS = 30 * 60 * 1000;      // capped at 30 minutes
const MUTE_RESET_MS = 24 * 60 * 60 * 1000; // mute history forgiven after a day
const MOD_STATE_KEY = 'nexora_circle_moderation';
const BLOCKED_KEY = 'nexora_circle_blocked';
const SAFETY_EMAIL = 'safety@thenexoraproject.xyz';
const RESERVED_NAMES = ['admin', 'administrator', 'moderator', 'mod', 'nexora', 'staff',
    'system', 'official', 'support', 'owner', 'developer', 'dev', 'server', 'bot'];

let recentSendTimes = [];
let recentMessages = [];
let muteTimer = null;
const groomingWarnedFor = new Set();
let selfHarmHelpShown = false;
let othersSelfHarmTipShown = false;

function filterApi() {
    return window.NexoraChatFilter || null;
}

function censor(text) {
    const f = filterApi();
    try { return f ? f.clean(text) : text; } catch (e) { return text; }
}

function analyzeText(text) {
    const f = filterApi();
    try { if (f) return f.analyze(text); } catch (e) {}
    return { text: text, changed: false, categories: [], severe: false,
        links: false, personalInfo: false, grooming: false, selfHarm: false };
}

function notify(kind, text) {
    if (window.NexoraNotify && typeof NexoraNotify[kind] === 'function') NexoraNotify[kind](text);
}

function formatDuration(ms) {
    const s = Math.ceil(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m}m ${r}s` : `${m}m`;
}

/* Strikes and mutes (kept in localStorage so a reload doesn't reset them) */

function loadModState() {
    try {
        const s = JSON.parse(localStorage.getItem(MOD_STATE_KEY));
        if (s && typeof s === 'object') return s;
    } catch (e) {}
    return { strikes: [], muteUntil: 0, mutes: 0, lastMute: 0 };
}

function saveModState(state) {
    try { localStorage.setItem(MOD_STATE_KEY, JSON.stringify(state)); } catch (e) {}
}

function muteRemainingMs() {
    return Math.max(0, (loadModState().muteUntil || 0) - Date.now());
}

function addStrikes(count) {
    const state = loadModState();
    const now = Date.now();
    if (state.lastMute && now - state.lastMute > MUTE_RESET_MS) state.mutes = 0;
    state.strikes = (state.strikes || []).filter(t => now - t < STRIKE_WINDOW_MS);
    for (let i = 0; i < count; i++) state.strikes.push(now);

    let mutedFor = 0;
    if (state.strikes.length >= STRIKES_TO_MUTE) {
        mutedFor = Math.min(BASE_MUTE_MS * Math.pow(2, state.mutes || 0), MAX_MUTE_MS);
        state.muteUntil = now + mutedFor;
        state.mutes = (state.mutes || 0) + 1;
        state.lastMute = now;
        state.strikes = [];
    }
    saveModState(state);
    if (mutedFor) applyMuteUi();
    return { strikes: state.strikes.length, mutedFor: mutedFor };
}

function applyMuteUi() {
    const input = document.getElementById('messageInput');
    if (!input) return;
    if (muteTimer) { clearInterval(muteTimer); muteTimer = null; }

    const update = () => {
        const field = document.getElementById('messageInput');
        if (!field) { clearInterval(muteTimer); muteTimer = null; return; }
        const left = muteRemainingMs();
        if (left > 0) {
            field.disabled = true;
            field.placeholder = `Muted for ${formatDuration(left)} for breaking the chat rules`;
        } else {
            field.disabled = false;
            field.placeholder = 'Type a message...';
            clearInterval(muteTimer);
            muteTimer = null;
        }
    };
    update();
    if (muteRemainingMs() > 0) muteTimer = setInterval(update, 1000);
}

function announceStrikes(result, reason) {
    if (result.mutedFor) {
        notify('error', `You've been muted for ${formatDuration(result.mutedFor)} for breaking the chat rules.`);
    } else {
        const left = STRIKES_TO_MUTE - result.strikes;
        notify('warning', `${reason} ${left <= 1 ? 'One more and you will be muted.' : 'Keep it friendly or you will be muted.'}`);
    }
}

/* Usernames */

function isUsernameAllowed(name) {
    const a = analyzeText(name);
    if (a.categories.length || a.links || a.personalInfo) {
        notify('warning', "That username isn't allowed. Please pick another one.");
        return false;
    }
    const plain = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (RESERVED_NAMES.some(r => plain === r || (r.length > 3 && plain.startsWith(r)))) {
        notify('warning', 'That username is reserved. Please pick another one.');
        return false;
    }
    return true;
}

/* Blocking (per device) */

function getBlocked() {
    try {
        const list = JSON.parse(localStorage.getItem(BLOCKED_KEY));
        return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
}

function isBlocked(username) {
    return getBlocked().includes(String(username || '').toLowerCase());
}

function setBlocked(username, blocked) {
    const key = String(username || '').toLowerCase();
    if (!key) return;
    let list = getBlocked().filter(u => u !== key);
    if (blocked) list.push(key);
    try { localStorage.setItem(BLOCKED_KEY, JSON.stringify(list)); } catch (e) {}
}

function blockUser(username) {
    if (!username || username === currentUsername) return;
    const shown = censor(username);
    if (!confirm(`Block ${shown}? You won't see their messages in any circle on this device.`)) return;
    setBlocked(username, true);
    document.querySelectorAll('#messages .message[data-user]').forEach(el => {
        if (el.getAttribute('data-user').toLowerCase() === username.toLowerCase()) el.remove();
    });
    addSystemMessage(`You blocked ${shown}. You can unblock them from the member list.`);
    updateUsersList();
}

function unblockUser(username) {
    setBlocked(username, false);
    addSystemMessage(`You unblocked ${censor(username)}. You'll see their new messages.`);
    updateUsersList();
}

function reportMessage(username, rawText, timestamp) {
    const room = currentRoomCode === PUBLIC_ROOM_CODE ? 'Public Circle' : `Private circle ${currentRoomCode}`;
    let when = '';
    try { when = new Date(Number(timestamp) || Date.now()).toISOString(); } catch (e) {}
    const subject = `Chat report: ${username}`;
    const body = [
        `Reported user: ${username}`,
        `Circle: ${room}`,
        `Time: ${when}`,
        `Message: ${rawText || '(no message)'}`,
        `Reported by: ${currentUsername}`,
        '',
        'What happened (optional):',
        ''
    ].join('\n');
    window.location.href = `mailto:${SAFETY_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    notify('info', `Your email app should open with the report filled in. If it doesn't, email ${SAFETY_EMAIL}. You can also block this user.`);
}

// One click handler for the whole page. It looks up the current chatroom
// instance each time, because this script is re-run when the view reloads.
window.NexoraCircleModeration = {
    block: blockUser,
    unblock: unblockUser,
    report: reportMessage
};
if (!window.__nexoraCircleModerationBound) {
    window.__nexoraCircleModerationBound = true;
    document.addEventListener('click', function (event) {
        const btn = event.target.closest && event.target.closest('[data-mod-action]');
        if (!btn || !window.NexoraCircleModeration) return;
        event.preventDefault();
        const mod = window.NexoraCircleModeration;
        const action = btn.getAttribute('data-mod-action');
        const msg = btn.closest('.message');
        const user = btn.getAttribute('data-user') || (msg && msg.getAttribute('data-user')) || '';
        if (action === 'block') mod.block(user);
        else if (action === 'unblock') mod.unblock(user);
        else if (action === 'report' && msg) mod.report(user, msg.getAttribute('data-raw'), msg.getAttribute('data-time'));
    });
}

/* Safety notices */

function addNotice(kind, html) {
    const messagesDiv = document.getElementById('messages');
    if (!messagesDiv) return;
    const div = document.createElement('div');
    div.className = `system-message moderation-notice ${kind}`;
    div.innerHTML = html; // trusted, fixed text only
    messagesDiv.appendChild(div);
    messagesDiv.scrollTop = messagesDiv.scrollHeight;
}

function showRulesNotice() {
    addNotice('rules',
        '<strong>Circle rules:</strong> be kind. Swearing is censored, slurs and threats are blocked, ' +
        'and links and personal info are hidden. Breaking the rules gets you muted. ' +
        'Use <em>Report</em> or <em>Block</em> on any message that bothers you.');
}

function showSelfHarmHelp() {
    if (selfHarmHelpShown) return;
    selfHarmHelpShown = true;
    addNotice('support',
        '<strong>You matter, and you don\'t have to go through this alone.</strong> ' +
        'In the US, call or text <strong>988</strong> (Suicide &amp; Crisis Lifeline) or text <strong>HOME</strong> to <strong>741741</strong>. ' +
        'Outside the US, find a free helpline at ' +
        '<a href="https://findahelpline.com" target="_blank" rel="noopener noreferrer">findahelpline.com</a>. ' +
        'Talking to a trusted adult or friend can help too.');
}

function showOthersSelfHarmTip() {
    if (othersSelfHarmTipShown) return;
    othersSelfHarmTipShown = true;
    addNotice('support',
        'If someone here seems to be in danger, encourage them to call or text <strong>988</strong> ' +
        '(US) or visit <a href="https://findahelpline.com" target="_blank" rel="noopener noreferrer">findahelpline.com</a>, ' +
        'and tell a trusted adult. If they are in immediate danger, call your local emergency number.');
}

/* Sending */

function sendMessage() {
    const input = document.getElementById('messageInput');
    let raw = input.value.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!raw) return;

    const muteLeft = muteRemainingMs();
    if (muteLeft > 0) {
        notify('warning', `You're muted for ${formatDuration(muteLeft)} for breaking the chat rules.`);
        applyMuteUi();
        return;
    }

    const now = Date.now();
    recentSendTimes = recentSendTimes.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
    if (recentSendTimes.length >= RATE_LIMIT_COUNT) {
        notify('warning', 'Slow down! You are sending messages too fast.');
        return;
    }

    const f = filterApi();
    if (f) raw = f.tidy(raw);
    const result = analyzeText(raw);

    // Slurs, threats and telling people to hurt themselves are not sent at all.
    if (result.severe) {
        input.value = '';
        announceStrikes(addStrikes(SEVERE_STRIKES), "That message wasn't sent: slurs, threats and telling people to hurt themselves aren't allowed.");
        return;
    }

    const message = result.text;
    const dupKey = message.toLowerCase().replace(/\s+/g, ' ');
    recentMessages = recentMessages.filter(m => now - m.t < DUPLICATE_WINDOW_MS);
    if (recentMessages.filter(m => m.k === dupKey).length >= DUPLICATE_LIMIT) {
        notify('warning', "Please don't send the same message over and over.");
        return;
    }

    if (!(ws && ws.readyState === WebSocket.OPEN)) {
        notify('error', 'Not connected. Please refresh and try again.');
        return;
    }

    recentSendTimes.push(now);
    recentMessages.push({ k: dupKey, t: now });
    ws.send(JSON.stringify({
        action: 'sendMessage',
        roomCode: currentRoomCode,
        username: currentUsername,
        message: message
    }));

    // Display own message immediately (don't wait for server echo)
    displayMessage(currentUsername, message, now, true);

    if (!roomUsers.includes(currentUsername)) {
        roomUsers.push(currentUsername);
        updateUsersList();
    }
    input.value = '';

    if (result.categories.length) {
        announceStrikes(addStrikes(1), 'Some words were censored.');
    }
    if (result.personalInfo) {
        notify('info', 'We hid personal info in your message (like a phone number, address, email or account name). Never share these with people you meet online.');
    }
    if (result.links) {
        notify('info', "Links aren't allowed in chat, so we removed it.");
    }
    if (result.selfHarm) showSelfHarmHelp();
}

/* Displaying */

function escapeAttr(text) {
    return escapeHtml(String(text == null ? '' : text)).replace(/"/g, '&quot;');
}

function formatTime(timestamp) {
    if (timestamp) {
        const date = new Date(timestamp);
        if (!isNaN(date.getTime())) {
            return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }
    }
    return 'Now';
}

function buildMessageHtml(rawUser, rawText, shownUser, shownText, timestamp, isOwn, showSafetyTip) {
    const ts = Number(timestamp) || Date.now();
    let html = '<div class="message' + (isOwn ? ' own' : '') + '"' +
        ' data-user="' + escapeAttr(rawUser) + '"' +
        ' data-raw="' + escapeAttr(rawText) + '"' +
        ' data-time="' + ts + '">' +
        '<div class="message-username">' + escapeHtml(shownUser) + '</div>' +
        '<div class="message-content">' + escapeHtml(shownText) + '</div>' +
        '<div class="message-time">' + formatTime(timestamp) + '</div>';
    if (!isOwn) {
        html += '<div class="message-actions">' +
            '<button type="button" class="msg-action" data-mod-action="report" title="Report this message">Report</button>' +
            '<button type="button" class="msg-action" data-mod-action="block" title="Hide messages from this user">Block</button>' +
            '</div>';
    }
    if (showSafetyTip) {
        html += '<div class="message-safety-tip">Be careful: never share your age, school, address, photos or other accounts with people you meet online. ' +
            'If someone makes you uncomfortable, block and report them, and tell a trusted adult.</div>';
    }
    return html + '</div>';
}

function displayMessage(username, message, timestamp, isOwn) {
    const messagesDiv = document.getElementById('messages');

    // Validate inputs
    if (!username || !message) {
        console.error('[Chatroom] Invalid message data:', { username, message, timestamp });
        return;
    }
    if (!isOwn && isBlocked(username)) return;

    const result = analyzeText(message);
    const shownUser = censor(username);
    const shownText = result.text;

    // Show a safety tip the first time someone asks for personal details,
    // photos, secrets or meetups.
    let showSafetyTip = false;
    if (!isOwn && result.grooming && !groomingWarnedFor.has(username.toLowerCase())) {
        groomingWarnedFor.add(username.toLowerCase());
        showSafetyTip = true;
    }

    const html = buildMessageHtml(username, message, shownUser, shownText, timestamp, isOwn, showSafetyTip);

    // If not on the chatroom page, save to sessionStorage and fire a notification
    if (!messagesDiv) {
        try {
            const stateJSON = sessionStorage.getItem(CHATROOM_STATE_KEY);
            if (stateJSON) {
                const savedState = JSON.parse(stateJSON);
                savedState.messagesHTML += html;
                savedState.timestamp = Date.now();
                sessionStorage.setItem(CHATROOM_STATE_KEY, JSON.stringify(savedState));
            }
        } catch (e) {}
        if (!isOwn) {
            document.dispatchEvent(new CustomEvent('circle:notification', {
                detail: { username: shownUser, message: shownText }
            }));
        }
        return;
    }

    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    const messageDiv = wrapper.firstChild;
    messagesDiv.appendChild(messageDiv);
    messagesDiv.scrollTop = messagesDiv.scrollHeight;

    if (!isOwn && result.selfHarm) showOthersSelfHarmTip();
}

function addSystemMessage(text) {
    const messagesDiv = document.getElementById('messages');
    const systemDiv = document.createElement('div');
    systemDiv.className = 'system-message';
    systemDiv.innerHTML = `<span class="system-icon">ℹ️</span> ${escapeHtml(text)}`;
    messagesDiv.appendChild(systemDiv);
    messagesDiv.scrollTop = messagesDiv.scrollHeight;
}

function updateUsersList() {
    const usersList = document.getElementById('usersList');
    const userCount = document.getElementById('userCount');
    
                            
    if (!usersList || !userCount) {
                return;
    }
    
    // Public Circle (000000) has no cap → just show the raw count. Private
    // rooms are capped at 10 members, shown as "N/10".
    const isPublic = currentRoomCode === PUBLIC_ROOM_CODE;
    if (isPublic) {
        userCount.textContent = roomUsers.length;
    } else {
        userCount.textContent = roomUsers.length + '/10';
    }

            
    usersList.innerHTML = '';
    
        
    const isPublicChat = currentRoomCode === PUBLIC_ROOM_CODE;
    
    // Sort users: owner first, then current user, then others
    const sortedUsers = [...roomUsers].sort((a, b) => {
        // Owner always first
        if (a === roomOwner) return -1;
        if (b === roomOwner) return 1;
        
        // Current user second (if not owner)
        if (a === currentUsername) return -1;
        if (b === currentUsername) return 1;
        
        // Others maintain original order
        return 0;
    });
    
        
    sortedUsers.forEach((user, index) => {
                const userDiv = document.createElement('div');
        userDiv.className = 'user-item';
        
        const usernameSpan = document.createElement('span');
        usernameSpan.className = 'user-name';
        usernameSpan.textContent = censor(user);
        
                // Only show owner badge if NOT in public chat
        if (user === roomOwner && roomOwner && !isPublicChat) {
            usernameSpan.classList.add('owner');
            userDiv.classList.add('owner');
                    } else {
                    }

        if (user === currentUsername) {
            usernameSpan.textContent += ' (You)';
            usernameSpan.classList.add('current-user');
            userDiv.classList.add('current-user');
        }
        
        userDiv.appendChild(usernameSpan);

        if (user !== currentUsername) {
            const blocked = isBlocked(user);
            if (blocked) {
                userDiv.classList.add('blocked');
                usernameSpan.textContent += ' (blocked)';
            }
            const blockBtn = document.createElement('button');
            blockBtn.type = 'button';
            blockBtn.className = 'user-block-btn';
            blockBtn.setAttribute('data-mod-action', blocked ? 'unblock' : 'block');
            blockBtn.setAttribute('data-user', user);
            blockBtn.textContent = blocked ? 'Unblock' : 'Block';
            userDiv.appendChild(blockBtn);
        }

        usersList.appendChild(userDiv);
    });
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function handleKeyPress(event) {
    if (event.key === 'Enter') {
        sendMessage();
    }
}

function redirectToCreateAccount() {
    // Account prompt removed  no-op
}

function continueAsGuest() {
    // Account prompt removed  no-op
}

(function() {
    function setupChoiceButtonTracking() {
        const choiceButtons = document.querySelectorAll('.nexora-chatroom .choice-button');
        if (!window.NexoraMouseTracking) return;

        choiceButtons.forEach(button => {
            if (button.dataset.mouseTrackingBound) return;
            button.dataset.mouseTrackingBound = 'true';
            window.NexoraMouseTracking.bindElement(button);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupChoiceButtonTracking);
    } else {
        setupChoiceButtonTracking();
    }
})();

    window.NexoraCircle = {
        initialized: true,
        saveChatroomState: saveChatroomState,
        restoreChatroomState: restoreChatroomState,
        _cleanup: function() {
            stopIdleTracking();
            // Save open WS for reuse instead of closing (avoids USERNAME_CONFLICT on reconnect)
            if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
                window._nexoraCirclePendingWs = ws;
            } else {
                if (ws) try { ws.close(); } catch(e) {}
                window._nexoraCirclePendingWs = null;
            }
            ws = null;
            if (chatroomMouseTrackingObserver) {
                chatroomMouseTrackingObserver.disconnect();
                chatroomMouseTrackingObserver = null;
            }
            chatroomMouseTrackingInitialized = false;
            trackedMouseElements.forEach(function(el) {
                if (typeof el._mouseTrackingCleanup === 'function') el._mouseTrackingCleanup();
            });
            trackedMouseElements.clear();
        }
    };

    window.saveChatroomState = saveChatroomState;
    window.restoreChatroomState = restoreChatroomState;

    window.showChoiceScreen = showChoiceScreen;
    window.showJoinForm = showJoinForm;
    window.showCreateForm = showCreateForm;
    window.createRoom = createRoom;
    window.joinRoom = joinRoom;
    window.joinPublicChat = joinPublicChat;
    window.joinPublicChatWithUsername = joinPublicChatWithUsername;
    window.sendMessage = sendMessage;
    window.handleKeyPress = handleKeyPress;
    window.toggleRoomCodeOverlay = toggleRoomCodeOverlay;
    window.leaveChat = leaveChat;
    window.redirectToCreateAccount = redirectToCreateAccount;
    window.continueAsGuest = continueAsGuest;

    setTimeout(loadSavedUsername, 100);

    let chatroomMouseTrackingInitialized = false;
    let chatroomMouseTrackingObserver = null;
    const trackedMouseElements = new Set();

    // Setup mouse tracking for interactive elements
    function setupMouseTracking() {
        if (chatroomMouseTrackingInitialized) {
            return;
        }

        if (document.documentElement.classList.contains('performance-no-mouse-tracking')) {
            console.log('[Chatroom Mouse Tracking] Disabled due to performance settings');
            return;
        }

        const container = document.querySelector('.nexora-chatroom .container');
        if (!container) {
            console.warn('[Chatroom Mouse Tracking] No container element found');
            return;
        }

        console.log('[Chatroom Mouse Tracking] Setting up mouse tracking for chatroom');
        
        // Helper function to add tracking to an element
        const addTracking = (element) => {
            if (!element || element._hasMouseTracking || document.documentElement.classList.contains('performance-no-mouse-tracking')) return;
            if (!window.NexoraMouseTracking) return;

            element._hasMouseTracking = true;

            const cleanup = window.NexoraMouseTracking.bindElement(element);
            element._mouseTrackingCleanup = () => {
                cleanup();
                element._hasMouseTracking = false;
                trackedMouseElements.delete(element);
            };
            trackedMouseElements.add(element);

            console.log('[Chatroom Mouse Tracking] Added tracking to:', element.className || element.id || element.tagName);
        };

        // Track mouse position on container
        addTracking(container);
        
        // Function to track all interactive elements
        const trackAllElements = () => {
            // Track mouse position on buttons
            const buttons = document.querySelectorAll('.nexora-chatroom button');
            buttons.forEach(addTracking);
            
            // Track mouse position on choice buttons
            const choiceButtons = document.querySelectorAll('.choice-button');
            choiceButtons.forEach(addTracking);
            
            // Track inputs
            const inputs = document.querySelectorAll('.nexora-chatroom input');
            inputs.forEach(addTracking);
        };
        
        trackAllElements();
        
        // Set up MutationObserver to track dynamically added elements
        const observer = new MutationObserver((mutations) => {
            let shouldRetrack = false;
            mutations.forEach((mutation) => {
                if (mutation.addedNodes.length > 0) {
                    shouldRetrack = true;
                }
            });
            if (shouldRetrack) {
                trackAllElements();
            }
        });
        
        // Observe the entire chatroom for changes
        const chatroom = document.querySelector('.nexora-chatroom');
        if (chatroom) {
            observer.observe(chatroom, { childList: true, subtree: true });
        }

        chatroomMouseTrackingObserver = observer;
        chatroomMouseTrackingInitialized = true;
        console.log('[Chatroom Mouse Tracking] Setup complete');
    }

    function teardownMouseTracking() {
        if (!chatroomMouseTrackingInitialized) return;
        trackedMouseElements.forEach((element) => {
            if (typeof element._mouseTrackingCleanup === 'function') {
                element._mouseTrackingCleanup();
            }
        });
        trackedMouseElements.clear();
        if (chatroomMouseTrackingObserver) {
            chatroomMouseTrackingObserver.disconnect();
            chatroomMouseTrackingObserver = null;
        }
        chatroomMouseTrackingInitialized = false;
        console.log('[Chatroom Mouse Tracking] Torn down due to performance settings');
    }
    
    // Initialize mouse tracking when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupMouseTracking);
    } else {
        setupMouseTracking();
    }

    document.addEventListener('settings:performanceChanged', (event) => {
        const disabled = event && event.detail && event.detail.settings ? !event.detail.settings.mouseTracking : document.documentElement.classList.contains('performance-no-mouse-tracking');
        if (disabled) {
            teardownMouseTracking();
        } else if (!chatroomMouseTrackingInitialized) {
            setupMouseTracking();
        }
    });

})();