package kubeauth

// loginBelief is what the gate of a connection believes of its login and of its cluster. All of it can be wrong, so there are three laws, whatever it believes and
// in whatever order things come (TestTheLawsOfTheGate):
//
//  1. A person who starts the connection gets past it. The login is made anew once, unless the last request worked with the one there is.
//  2. By itself, a login is made at most once for each change outside: the cluster answers again, the kubeconfig was written, the computer woke, or a login that
//     worked is refused or ends. An answer that is no clear yes or no says nothing: after the one run, the next real request decides. The one exception is a
//     program that failed quickly, and so asked nobody: it is run once more after a while, unless a person waits for it.
//  3. A login that worked and is refused for what it worked for is made anew once, whoever else is refused for reasons of their own.
//
// A login that is made uses up the allowance (spare), and one that is seen to work gives it back.
type loginBelief struct {
	// fixed is a login that is in the kubeconfig: a token, a password or a certificate. None is ever made, so all that is said of that here is not for it (onFixed).
	fixed   bool
	login   loginIs
	cluster clusterIs
	// owed is a login that is to be made before the next request.
	owed owed
	// making is a login that is being made, and joined says that a person started the connection since that began.
	making, joined bool
	// spare says that a refusal may have the login made anew.
	spare bool
	// promised says that a person started the connection while its login seemed good, and no request has shown yet that it is.
	promised bool
	// clear says of a refused login that the API server itself refused it. One that is refused behind something that blocks the question may be good for other
	// paths.
	clear bool
	// culprit is the path whose refusal used up the allowance where the API server could not be asked: only its success gives it back. anyPath is that of a
	// request that is not sent twice.
	culprit string
}

type loginIs int

const (
	loginUntested loginIs = iota
	loginGood
	loginRefused
	loginFailed
	// loginWaits is one whose program failed quickly. It is made once more after loginAgain.
	loginWaits
)

type clusterIs int

const (
	clusterUnknown clusterIs = iota
	clusterAnswers
	clusterAway
)

type owed int

const (
	owedNothing owed = iota
	// owedToChange is made once the cluster answers.
	owedToChange
	// owedToPerson is made at once: a look for the cluster can be wrong.
	owedToPerson
)

const anyPath = "*"

type loginEvent int

const (
	// pressed: a person started the connection.
	pressed loginEvent = iota
	// changed: the kubeconfig was written, or the computer woke.
	changed
	// clusterFound and clusterLost are what a look without a login found.
	clusterFound
	clusterLost
	// loginBegun: a login is being made, or looked at whether it lasts. loginLasts is one that did, so that none was made.
	loginBegun
	loginLasts
	// loginMade, loginNotMade and loginNotMadeQuickly are how the program ended.
	loginMade
	loginNotMade
	loginNotMadeQuickly
	// saidYes, saidNo and saidNothing are what the API server says of the login after a refusal of path. saidNothing is anything but a clear yes or no.
	saidYes
	saidNo
	saidNothing
	// saidKnown is an answer that an API server gives to those alone whom it knows, and that something in front of it can give to everyone. The gate takes it for
	// a yes where the login works for others and never worked for what is refused, and for nothing otherwise.
	saidKnown
	// refusedNow is saidNothing after a refusal of what this login worked for before.
	refusedNow
	// worked: a request for path was not refused.
	worked
)

// on is the whole table: what is believed after event. path is that of the request that the event is about, if there is one.
func (b loginBelief) on(event loginEvent, path string) loginBelief {
	if b.fixed {
		return b.onFixed(event)
	}
	closed := b.login == loginRefused || b.login == loginFailed || b.login == loginWaits || b.cluster == clusterAway
	switch event {
	case pressed:
		if b.login == loginGood && b.cluster != clusterAway {
			b.spare, b.promised, b.culprit, b.joined = true, true, "", b.making
			return b
		}
		return loginBelief{owed: owedToPerson, making: b.making, joined: b.making}
	case loginBegun:
		b.making, b.joined = true, false
	case loginLasts:
		b.making, b.joined = false, false
	case changed:
		if closed && b.owed != owedToPerson {
			return loginBelief{cluster: b.cluster, owed: owedToChange}
		}
	case clusterFound:
		b.cluster = clusterAnswers
	case clusterLost:
		if b.promised || b.owed == owedToPerson {
			return loginBelief{owed: owedToPerson}
		}
		b.cluster = clusterAway
		if b.owed == owedNothing {
			b.owed = owedToChange
		}
	case loginMade:
		if b.joined {
			// It may be from before the person put things right: it is shared, and one more is theirs if it is refused.
			return loginBelief{spare: true, promised: true}
		}
		return loginBelief{culprit: b.culprit}
	case loginNotMade, loginNotMadeQuickly:
		if b.joined {
			return loginBelief{owed: owedToPerson}
		}
		if event == loginNotMadeQuickly && b.owed != owedToPerson && b.login != loginWaits {
			return loginBelief{login: loginWaits}
		}
		return loginBelief{login: loginFailed}
	case saidYes:
		return loginBelief{login: loginGood, cluster: clusterAnswers, spare: true}
	case refusedNow:
		b.spare = true
		return b.on(saidNothing, path)
	case saidNo, saidNothing:
		switch {
		case b.spare || event == saidNo && b.login == loginGood: // One that worked was refused: that is a change, whatever used up the allowance.
			return loginBelief{login: b.login, owed: owedToChange, culprit: path}
		case event == saidNothing && b.login == loginGood:
			return b // Others work with it: it is refused for its path.
		}
		return loginBelief{login: loginRefused, cluster: clusterAnswers, clear: event == saidNo, culprit: path}
	case worked:
		if b.login == loginFailed || b.login == loginWaits || b.owed != owedNothing || b.cluster == clusterAway {
			return b // It was sent before that.
		}
		mended := b.culprit == "" || b.culprit == anyPath || b.culprit == path
		b.login, b.cluster, b.clear, b.promised = loginGood, clusterAnswers, false, false
		if mended {
			b.spare, b.culprit = true, ""
		}
	}
	return b
}

// onFixed is the column of the table for a login that is in the kubeconfig. A person who starts the connection, and a change outside, have the next request say
// how it stands.
func (b loginBelief) onFixed(event loginEvent) loginBelief {
	away := b.cluster == clusterAway
	switch event {
	case pressed:
		if b.login != loginGood || away {
			return loginBelief{fixed: true}
		}
	case changed:
		if b.login == loginRefused || away {
			return loginBelief{fixed: true, cluster: b.cluster}
		}
	case clusterFound:
		b.cluster = clusterAnswers
	case clusterLost:
		b.cluster = clusterAway
	case saidYes:
		return loginBelief{fixed: true, login: loginGood, cluster: clusterAnswers}
	case saidNo, saidNothing, refusedNow:
		if event == saidNothing && b.login == loginGood {
			return b // Others work with it: it is refused for its path.
		}
		return loginBelief{fixed: true, login: loginRefused, cluster: clusterAnswers, clear: event == saidNo}
	case worked:
		if !away {
			return loginBelief{fixed: true, login: loginGood, cluster: clusterAnswers}
		}
	}
	return b
}
