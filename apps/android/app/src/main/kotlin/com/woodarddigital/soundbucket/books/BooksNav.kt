package com.woodarddigital.soundbucket.books

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Books
import com.woodarddigital.soundbucket.nav.SermonDetail
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject

/** The Books tab and book detail. Sermons have their own tab and detail (see `sermons/SermonsNav.kt`). */
fun NavGraphBuilder.booksDestination(nav: NavHostController) {
    composable<Books> { BooksScreen(onBook = { nav.navigate(BookDetail(it)) }) }
    composable<BookDetail> { entry ->
        val id = entry.toRoute<BookDetail>().id
        // A sermon's id that reached the book route replaces this entry with Sermon detail.
        val onSermon = { nav.navigate(SermonDetail(id)) { popUpTo<BookDetail> { inclusive = true } }; Unit }
        BookRoute(
            id,
            onSermon = onSermon,
            content = { BookDetailScreen(onBack = { nav.popBackStack() }, onSermon = onSermon) },
        )
    }
}

/** Answers whether a book route's id is really a cached sermon (a stale link, a pin, a download row). */
@HiltViewModel
class BookRouteViewModel @Inject constructor(private val sermons: SermonsRepository) : ViewModel() {
    suspend fun isSermon(id: String): Boolean = sermons.isSermon(id)
}

/** A sermon id that reaches Book detail is sent to the sermon instead; anything else shows [content]. */
@Composable
private fun BookRoute(id: String, onSermon: () -> Unit, content: @Composable () -> Unit, vm: BookRouteViewModel = hiltViewModel()) {
    var checked by remember(id) { mutableStateOf(false) }
    LaunchedEffect(id) {
        if (vm.isSermon(id)) onSermon() else checked = true
    }
    if (checked) content() else Box(Modifier.fillMaxSize()) { SbLoading(Modifier.padding(top = 96.dp)) }
}
