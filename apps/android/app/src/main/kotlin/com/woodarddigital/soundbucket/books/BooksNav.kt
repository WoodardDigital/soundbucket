package com.woodarddigital.soundbucket.books

import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavHostController
import androidx.navigation.compose.composable
import com.woodarddigital.soundbucket.nav.BookDetail
import com.woodarddigital.soundbucket.nav.Books
import com.woodarddigital.soundbucket.nav.Sermons

/** The Books tab and book detail. */
fun NavGraphBuilder.booksDestination(nav: NavHostController) {
    composable<Books> { BooksScreen(onBook = { nav.navigate(BookDetail(it)) }) }
    composable<Sermons> { SermonsScreen(onBook = { nav.navigate(BookDetail(it)) }) }
    composable<BookDetail> { BookDetailScreen(onBack = { nav.popBackStack() }) }
}
